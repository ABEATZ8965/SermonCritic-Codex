'use strict';

const $ = (id) => document.getElementById(id);

const APP_VERSION = 'V6.4.9-LOCAL-BIBLE-DOCTRINE-LOAD-GUARD';
const RUBRIC_VERSION = 'R6.4.1-NA-STANCE-EVIDENCE-2026-08-17';
const PROMPT_VERSION = 'P6.4.9-DOCUMENT-GROUNDED-2026-10-13';
const PIPELINE_VERSION = 'BIBLE-DOCTRINE-CITATION-LOAD-GUARD-2STAGE-10';
const DEFAULT_MODEL = 'qwen3:8b';
const FALLBACK_MODELS = ['qwen3:8b', 'llama3.1:8b', 'gemma3:12b'];
const CONSISTENCY_SEED = 42;
const CACHE_PREFIX = 'sermonCriticLocalV6_4_9BibleDoctrine:';
const HISTORY_KEY = 'sermonCriticLocalV6_4History';
const PERF_KEY = 'sermonCriticLocalV6_4Performance';
const SYSTEM_INFO_KEY = 'sermonCriticLocalSystemInfoV1';

const RUBRIC = [
  {id:'text_fidelity', name:'본문 충실성', weight:14},
  {id:'exegesis', name:'해석의 정확성', weight:12},
  {id:'gospel', name:'복음 중심성', weight:12},
  {id:'reformed', name:'개혁신학 적합성', weight:12},
  {id:'christocentric', name:'그리스도 중심/구속사', weight:10},
  {id:'trinitarian', name:'삼위일체 균형', weight:8},
  {id:'law_gospel', name:'율법과 복음의 구분', weight:9},
  {id:'application', name:'적용의 적절성', weight:9},
  {id:'pastoral', name:'목회적 배려/청중 적합성', weight:7},
  {id:'structure', name:'설교 구조/전달 흐름', weight:7}
];

const CRITERION_IDS = new Set(RUBRIC.map((item) => item.id));
const STATUS_LABELS = {
  ASSESSED:'평가됨',
  NOT_APPLICABLE:'평가 제외',
  INSUFFICIENT_EVIDENCE:'근거 부족'
};
const ISSUE_LABELS = {
  strength:'강점',
  explicit_error:'명시적 오류',
  insufficient_explanation:'설명 부족',
  omission:'단순 미언급',
  required_omission:'필수 내용 누락',
  fact_check:'사실확인 필요',
  mixed:'혼합',
  none:'해당 없음'
};
const EVIDENCE_ROLES = new Set([
  'PREACHER_ASSERTION',
  'PREACHER_APPLICATION',
  'SCRIPTURE_QUOTE',
  'OTHER_VIEW',
  'OTHER_PARTICIPANT',
  'ILLUSTRATION',
  'QUESTION',
  'UNCERTAIN'
]);
const ROLE_LABELS = {
  PREACHER_ASSERTION:'설교자 주장',
  PREACHER_APPLICATION:'설교자 권면',
  SCRIPTURE_QUOTE:'성경 인용',
  OTHER_VIEW:'타 관점 소개',
  OTHER_PARTICIPANT:'다른 참석자 발언',
  ILLUSTRATION:'예화·사례',
  QUESTION:'질문',
  UNCERTAIN:'화자 불명확'
};
const THEOLOGICAL_CRITERIA = new Set([
  'text_fidelity','exegesis','gospel','reformed','christocentric','trinitarian','law_gospel'
]);
const PREACHER_NEGATIVE_ROLES = new Set(['PREACHER_ASSERTION','PREACHER_APPLICATION']);
const PREACHER_POSITIVE_ROLES = new Set(['PREACHER_ASSERTION','PREACHER_APPLICATION']);

let SYSTEM_INFO = null;
let SYSTEM_INFO_AT = 0;
let MODEL_CATALOG = [];
let ACTIVE_TUNE = null;
let MANUAL_UNLOCKED = false;
let LAST_RESULT = null;
let CANCELLED = false;
let ACTIVE_REQUEST_ID = '';
let RUN_STATE = null;
let JSON_RECOVERY_LOG = [];
let IS_BUSY = false, EFFECTIVE_TUNE = null, LAST_FAILURE = null;
let CONTROL_STATES = new Map();

function escapeHtml(value){
  return String(value ?? '').replace(/[&<>"']/g, (m) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
}

function clamp(value, min, max){
  return Math.max(min, Math.min(max, Number(value) || 0));
}

function monotonicNow(){
  return globalThis.performance?.now ? globalThis.performance.now() : Date.now();
}

function modelText(value, seen=new Set(), depth=0){
  if(typeof value === 'string') return value.trim();
  if(typeof value === 'number') return String(value);
  if(!value || typeof value !== 'object' || depth > 8 || seen.has(value)) return '';
  seen.add(value);
  for(const key of ['name','model','id','tag']){
    const text = modelText(value[key], seen, depth + 1);
    if(text) return text;
  }
  for(const nested of Object.values(value)){
    if(nested && typeof nested === 'object'){
      const text = modelText(nested, seen, depth + 1);
      if(text) return text;
    }
  }
  return '';
}

function normalizeModelEntry(item){
  const name = modelText(item);
  if(!name) return null;
  const source = item && typeof item === 'object' ? item : {};
  const nested = source.model && typeof source.model === 'object'
    ? source.model
    : (source.name && typeof source.name === 'object' ? source.name : {});
  return {
    ...source,
    name,
    digest:modelText(source.digest) || modelText(nested.digest),
    size:source.size ?? nested.size ?? null,
    modified_at:modelText(source.modified_at) || modelText(nested.modified_at)
  };
}

function readableError(value, fallback='알 수 없는 오류'){
  if(typeof value === 'string') return value.trim() || fallback;
  if(typeof value === 'number' || typeof value === 'boolean') return String(value);
  if(!value) return fallback;
  if(Array.isArray(value)){
    const parts = value.map((item) => readableError(item, '')).filter(Boolean);
    return parts.join(' · ') || fallback;
  }
  if(typeof value === 'object'){
    for(const key of ['message','error','detail','reason','status']){
      if(value[key] !== undefined && value[key] !== value){
        const text = readableError(value[key], '');
        if(text) return text;
      }
    }
    try{
      const json = JSON.stringify(value);
      if(json && json !== '{}') return json;
    }catch(_error){}
  }
  return fallback;
}

function clampStep(value, min, max, step){
  return Math.round(clamp(value, min, max) / step) * step;
}

function clipText(value, max=1200){
  const text = String(value || '').trim();
  if(text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head - 40;
  return `${text.slice(0, head)}\n[…중간 생략…]\n${text.slice(-tail)}`;
}

function short(value, max=100){
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function markdownCell(value){
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function stableStringify(value){
  if(value === null || typeof value !== 'object') return JSON.stringify(value);
  if(Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function hashString(value){
  const text = String(value || '');
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for(let i=0; i<text.length; i+=1){
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function makeRequestId(){
  if(globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function formatDuration(seconds){
  if(!Number.isFinite(seconds) || seconds < 0) return '계산 중';
  const rounded = Math.max(0, Math.round(seconds));
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  if(hours) return `${hours}시간 ${minutes}분`;
  if(minutes) return `${minutes}분 ${String(secs).padStart(2, '0')}초`;
  return `${secs}초`;
}

function inferModelBillions(name){
  const text = String(name || '').toLowerCase();
  const match = text.match(/(?:^|[:\-_])(\d+(?:\.\d+)?)b(?:$|[:\-_])/i) || text.match(/(\d+(?:\.\d+)?)b/i);
  return match ? Number(match[1]) : 8;
}

function selectedDepth(){
  return $('analysisDepth')?.value || 'auto';
}

function getInputs(){
  return {
    title:$('title').value.trim(),
    audience:$('audience').value,
    sermonType:$('sermonType').value,
    textRange:$('textRange').value.trim(),
    textUsage:$('textUsage').value,
    currentText:$('currentText').value.trim(),
    passageSource:passageSourceMeta(),
    useDoctrine:$('useDoctrine').checked,
    doctrineVersion:$('useDoctrine').checked ? (DOCTRINE_DB?.version || '') : '',
    previousText:$('previousText').value.trim(),
    sermon:$('sermon').value.trim(),
    model:$('model').value.trim() || DEFAULT_MODEL,
    analysisDepth:selectedDepth()
  };
}

function getModelInfo(name){
  const normalized = String(name || '').toLowerCase();
  return MODEL_CATALOG.find((item) => String(item.name || '').toLowerCase() === normalized) || null;
}

function getPerformanceMap(){
  try{return JSON.parse(localStorage.getItem(PERF_KEY) || '{}');}
  catch(_error){return {};}
}

function getPerformanceProfile(model){
  return getPerformanceMap()[String(model || '').toLowerCase()] || null;
}

function recordPerformance(model, response, elapsedSeconds){
  const key = String(model || '').toLowerCase();
  const map = getPerformanceMap();
  const previous = map[key] || {samples:0, avgSeconds:0, tokensPerSecond:0};
  const evalSeconds = Number(response?.eval_duration || 0) / 1e9;
  const tokensPerSecond = evalSeconds > 0 ? Number(response?.eval_count || 0) / evalSeconds : 0;
  const samples = Math.min(40, Number(previous.samples || 0) + 1);
  const alpha = previous.samples ? 0.28 : 1;
  map[key] = {
    samples,
    avgSeconds:Math.round(((Number(previous.avgSeconds || 0) * (1-alpha)) + (elapsedSeconds * alpha)) * 10) / 10,
    tokensPerSecond:tokensPerSecond > 0
      ? Math.round(((Number(previous.tokensPerSecond || 0) * (1-alpha)) + (tokensPerSecond * alpha)) * 10) / 10
      : Number(previous.tokensPerSecond || 0)
  };
  try{localStorage.setItem(PERF_KEY, JSON.stringify(map));}catch(_error){}
}

async function api(path, body){
  let response;
  try{response = await fetch(path, {
    method:body ? 'POST' : 'GET',
    headers:{'Content-Type':'application/json'},
    body:body ? JSON.stringify(body) : undefined
  });}catch(error){throw Object.assign(new Error('프로그램의 로컬 서버와 연결이 끊어졌습니다.'),{code:'local_server_unreachable',details:readableError(error),guidance:'실행 창이 열려 있는지 확인한 뒤 새 폴더의 run_windows.bat를 실행하세요.'});}
  const data = await response.json().catch(() => ({error:'서버 응답을 해석하지 못했습니다.'}));
  if(!response.ok){
    const error = new Error(readableError(data?.error ?? data, `HTTP ${response.status}`));
    error.cancelled = Boolean(data.cancelled);
    error.code = data.code || 'http_error';
    error.details = readableError(data.details, '');
    error.guidance = readableError(data.guidance, '');
    error.httpStatus = response.status;
    throw error;
  }
  return data;
}

function browserSystemInfo(){
  const totalRam = Number(navigator.deviceMemory || 8);
  return {cpu_count:navigator.hardwareConcurrency || 4,ram_total_gb:totalRam,ram_available_gb:Math.round(totalRam * 0.55 * 10) / 10,platform:'browser-fallback'};
}

function readCachedSystemInfo(){
  try{
    const cached = JSON.parse(localStorage.getItem(SYSTEM_INFO_KEY) || 'null');
    if(cached?.info && Number(cached?.at || 0) > 0) return cached;
  }catch(_error){}
  return null;
}

function saveCachedSystemInfo(info){
  try{localStorage.setItem(SYSTEM_INFO_KEY, JSON.stringify({at:Date.now(),info}));}catch(_error){}
}

async function loadSystemInfo(){
  try{SYSTEM_INFO = await api('/api/system');}
  catch(_error){
    SYSTEM_INFO = browserSystemInfo();
  }
  SYSTEM_INFO_AT = Date.now();
  saveCachedSystemInfo(SYSTEM_INFO);
  return SYSTEM_INFO;
}

function splitSentences(text){
  return String(text || '')
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?。！？]|다\.|요\.|죠\.|니다\.|까\.)\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function bibleRefs(text){
  const books = '창|출|레|민|신|수|삿|룻|삼상|삼하|왕상|왕하|대상|대하|스|느|에|욥|시|잠|전|아|사|렘|애|겔|단|호|욜|암|옵|욘|미|나|합|습|학|슥|말|마|막|눅|요|행|롬|고전|고후|갈|엡|빌|골|살전|살후|딤전|딤후|딛|몬|히|약|벧전|벧후|요일|요이|요삼|유|계|창세기|출애굽기|레위기|민수기|신명기|여호수아|사사기|룻기|사무엘상|사무엘하|열왕기상|열왕기하|역대상|역대하|에스라|느헤미야|에스더|욥기|시편|잠언|전도서|아가|이사야|예레미야|예레미야애가|에스겔|다니엘|호세아|요엘|아모스|오바댜|요나|미가|나훔|하박국|스바냐|학개|스가랴|말라기|마태복음|마가복음|누가복음|요한복음|사도행전|로마서|고린도전서|고린도후서|갈라디아서|에베소서|빌립보서|골로새서|데살로니가전서|데살로니가후서|디모데전서|디모데후서|디도서|빌레몬서|히브리서|야고보서|베드로전서|베드로후서|요한일서|요한이서|요한삼서|유다서|요한계시록';
  const regex = new RegExp(`(${books})\\s*\\d+[:장]\\s*\\d+(?:\\s*[-~–]\\s*\\d+)?`, 'g');
  return [...new Set((String(text || '').match(regex) || []).map((item) => item.replace(/\s+/g, ' ').trim()))];
}

function normalizeSpeakerLabel(value){
  const label = String(value || '').replace(/\s+/g, ' ').trim();
  const korean = label.match(/^(참석자|화자|발화자)\s*(.+)$/i);
  if(korean) return `${korean[1]} ${korean[2]}`;
  const english = label.match(/^speaker\s*(.+)$/i);
  return english ? `Speaker ${english[1]}` : label;
}

function analyzeSpeakerProfile(sermon){
  const source = String(sermon || '');
  const headerPattern = /^[ \t]*(?:\[)?((?:참석자|화자|발화자)[ \t]*[0-9A-Za-z가-힣_-]+|speaker[ \t]*[0-9A-Za-z_-]+)(?:\])?[ \t]*(?:\d{1,2}:\d{2}(?::\d{2})?)?[ \t]*(?::|-)?[ \t]*(.*)$/gmi;
  const matches = [...source.matchAll(headerPattern)];
  const totalPlainChars = source.replace(/\s/g, '').length;
  if(!matches.length){
    return {
      detected:false,multiSpeaker:false,primarySpeaker:'설교자',primaryShare:1,
      totalSpeechChars:totalPlainChars,speakers:[{name:'설교자',chars:totalPlainChars,turns:1,share:1}],
      segments:[{speaker:'설교자',start:0,end:source.length}]
    };
  }

  const stats = new Map();
  const segments = [];
  matches.forEach((match, index) => {
    const speaker = normalizeSpeakerLabel(match[1]);
    const inlineText = String(match[2] || '');
    const start = inlineText.trim()
      ? Number(match.index) + match[0].lastIndexOf(inlineText)
      : Number(match.index) + match[0].length;
    const end = index + 1 < matches.length ? Number(matches[index + 1].index) : source.length;
    const speech = source.slice(start, end);
    const chars = speech.replace(/\s/g, '').length;
    const previous = stats.get(speaker) || {name:speaker,chars:0,turns:0,firstIndex:index};
    previous.chars += chars;
    previous.turns += 1;
    stats.set(speaker, previous);
    segments.push({speaker,start,end});
  });

  const totalSpeechChars = [...stats.values()].reduce((sum, item) => sum + item.chars, 0);
  const speakers = [...stats.values()]
    .sort((a,b) => (b.chars - a.chars) || (a.firstIndex - b.firstIndex))
    .map((item) => ({
      name:item.name,chars:item.chars,turns:item.turns,
      share:totalSpeechChars ? item.chars / totalSpeechChars : 0
    }));
  const primary = speakers[0] || {name:normalizeSpeakerLabel(matches[0]?.[1]),share:0};
  return {
    detected:true,multiSpeaker:speakers.length > 1,primarySpeaker:primary.name,
    primaryShare:primary.share,totalSpeechChars,speakers,segments
  };
}

function speakerAtPosition(profile, position){
  if(!profile || !Number.isInteger(position) || position < 0) return '';
  const segment = (profile.segments || []).find((item) => position >= item.start && position < item.end);
  return segment?.speaker || '';
}

function speakerProfileSummary(profile){
  if(!profile?.detected) return '참석자 표기 없음 — 설교 전문 전체를 설교자 발언으로 처리';
  const distribution = (profile.speakers || []).map((item) => `${item.name} ${Math.round(item.share * 100)}%`).join(', ');
  return `발화량 최다 설교자: ${profile.primarySpeaker} (${Math.round(profile.primaryShare * 100)}%) · 발화 비율: ${distribution}`;
}

function localAnalyze(inputs){
  const sermon = inputs.sermon;
  const sentences = splitSentences(sermon);
  const wordCount = (sermon.match(/\S+/g) || []).length;
  const structureTerms = ['첫째','둘째','셋째','마지막','결론','정리하면','서론','본론','적용','그러므로','다시 말해'];
  const currentText = String(inputs.currentText || '').trim();
  const previousText = String(inputs.previousText || '').trim();
  const speakerProfile = analyzeSpeakerProfile(sermon);
  return {
    analyzedAt:new Date().toLocaleString(),
    sermonLength:sermon.length,
    wordCount,
    estimatedMinutes:Math.max(1, Math.round(wordCount / 135)),
    sentenceCount:sentences.length,
    averageSentenceLength:sentences.length ? Math.round(sermon.length / sentences.length) : 0,
    refs:bibleRefs(`${sermon} ${inputs.textRange}`),
    structureHits:structureTerms.filter((term) => sermon.includes(term)),
    hasCurrentText:Boolean(currentText),
    hasPreviousText:Boolean(previousText),
    currentTextLength:currentText.length,
    previousTextLength:previousText.length,
    currentTextHash:currentText ? hashString(currentText) : '',
    previousTextHash:previousText ? hashString(previousText) : '',
    speakerProfile,
    inputHash:hashString(stableStringify({
      title:inputs.title,
      audience:inputs.audience,
      sermonType:inputs.sermonType,
      textRange:inputs.textRange,
      textUsage:inputs.textUsage,
      currentText:inputs.currentText,
      previousText:inputs.previousText,
      sermon:inputs.sermon
    }))
  };
}

function chunkTextSmart(text, targetSize=4000, overlap=260){
  const source = String(text || '').trim();
  if(!source) return [];
  const chunks = [];
  let start = 0;
  while(start < source.length){
    let end = Math.min(source.length, start + targetSize);
    if(end < source.length){
      const searchFloor = start + Math.floor(targetSize * 0.72);
      const window = source.slice(searchFloor, end);
      const candidates = [window.lastIndexOf('\n\n'), window.lastIndexOf('. '), window.lastIndexOf('다. '), window.lastIndexOf('요. ')];
      const boundary = Math.max(...candidates);
      if(boundary >= 0) end = searchFloor + boundary + 2;
    }
    if(end <= start) end = Math.min(source.length, start + targetSize);
    chunks.push(source.slice(start, end));
    if(end >= source.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

function estimateChunkCount(textLength, targetSize, overlap){
  const length = Math.max(0, Number(textLength) || 0);
  const size = Math.max(1, Number(targetSize) || 1);
  const step = Math.max(1, size - Math.max(0, Number(overlap) || 0));
  if(length <= size) return 1;
  return 1 + Math.ceil((length - size) / step);
}

function computeAutoTune(){
  const inputs = getInputs();
  const length = inputs.sermon.length;
  const modelB = inferModelBillions(inputs.model);
  const depth = selectedDepth();
  const totalRam = Number(SYSTEM_INFO?.ram_total_gb || navigator.deviceMemory || 8);
  const availableRam = Number(SYSTEM_INFO?.ram_available_gb || totalRam * 0.55);
  const cores = Number(SYSTEM_INFO?.cpu_count || navigator.hardwareConcurrency || 4);
  const profile = getPerformanceProfile(inputs.model);
  const estimatedModelRam = Math.max(5, (modelB * 0.65) + 2);
  let capacityTier = totalRam >= 24 && availableRam >= 12 && cores >= 8 ? 'high' : 'standard';
  if(totalRam < 16 || availableRam < estimatedModelRam || cores < 6) capacityTier = 'constrained';
  let numCtx = capacityTier === 'high' ? 8192 : (capacityTier === 'standard' ? 7168 : (totalRam >= 12 ? 5120 : 4096));
  const slowProfile = Boolean((profile?.tokensPerSecond && profile.tokensPerSecond < 6) || (profile?.avgSeconds && profile.avgSeconds > 240));
  const targetEvidenceCalls = depth === 'maximum' ? 4 : (depth === 'deep' ? 3 : 2);
  const overlap = depth === 'auto' ? 120 : (depth === 'deep' ? 180 : 200);
  const desiredChunk = length ? Math.ceil((length + (overlap * Math.max(0, targetEvidenceCalls - 1))) / targetEvidenceCalls) + 80 : 5600;
  let chunkSize = depth === 'maximum'
    ? clampStep(desiredChunk, 4200, 5600, 100)
    : (depth === 'deep' ? clampStep(desiredChunk, 4800, 6800, 100) : clampStep(desiredChunk, 5200, 7200, 100));
  if(capacityTier === 'high') chunkSize = Math.min(chunkSize + 400, depth === 'auto' ? 7600 : (depth === 'deep' ? 7200 : 6000));
  if(capacityTier === 'constrained') chunkSize = Math.min(chunkSize, depth === 'auto' ? 4400 : (depth === 'deep' ? 4200 : 4000));
  if(slowProfile && depth !== 'maximum') chunkSize = Math.min(depth === 'auto' ? 7400 : 6700, chunkSize + 400);
  let numPredict = depth === 'maximum' ? 1350 : (depth === 'deep' ? 1250 : 1150);
  if(slowProfile) numPredict -= 50;
  if(capacityTier === 'constrained') numPredict -= 50;
  numPredict = clampStep(numPredict, 1050, 1400, 50);
  let evidenceOut = depth === 'maximum' ? 520 : (depth === 'deep' ? 470 : 420);
  if(slowProfile) evidenceOut = Math.max(370, evidenceOut - 40);
  if(capacityTier === 'constrained') evidenceOut = Math.max(350, evidenceOut - 40);
  const integratedAudit = depth !== 'auto';
  const separateAudit = false;
  const threads = Math.max(2, Math.min(capacityTier === 'high' ? 10 : 8, cores));
  const chunkCount = estimateChunkCount(length, chunkSize, overlap);
  const plannedCalls = chunkCount + 1;
  const estimatedSeconds = profile?.avgSeconds ? Math.round(profile.avgSeconds * plannedCalls) : null;
  return {numCtx,numPredict,evidenceOut,chunkSize,integratedAudit,separateAudit,overlap,threads,totalRam,availableRam,cores,modelB,depth,plannedCalls,chunkCount,estimatedSeconds,slowProfile,capacityTier,performanceProfile:profile};
}

function applyAutoTune(tune){
  ACTIVE_TUNE = tune;
  $('numCtx').value = tune.numCtx;
  $('numPredict').value = tune.numPredict;
  $('chunkSize').value = tune.chunkSize;
  $('auditReview').checked = false;
  for(const id of ['numCtx','numPredict','chunkSize']){
    const element = $(id);
    if(MANUAL_UNLOCKED) element.removeAttribute('readonly');
    else element.setAttribute('readonly', '');
  }
  $('auditReview').disabled = !MANUAL_UNLOCKED;
  const speed = tune.performanceProfile?.tokensPerSecond ? ` · 이전 실측 ${tune.performanceProfile.tokensPerSecond} tok/s` : ' · 첫 실행 후 모델 속도 학습';
  const estimate = tune.estimatedSeconds ? ` · 예상 ${formatDuration(tune.estimatedSeconds)}` : '';
  const auditMode = tune.integratedAudit ? '통합 포함(추가 호출 없음)' : '생략';
  const slow = tune.slowProfile ? ' · 저속 모델 예산 축소' : '';
  const capacity = tune.capacityTier === 'high' ? '여유' : (tune.capacityTier === 'constrained' ? '절약' : '표준');
  const calculation = Number.isFinite(tune.calculationMs) ? ` · 설정 계산 ${tune.calculationMs.toFixed(1)}ms` : '';
  $('autoTuneSummary').textContent = `컴퓨터 자동 최적화(${capacity}) · RAM ${tune.totalRam}GB/사용 가능 ${tune.availableRam}GB · CPU ${tune.cores}스레드 · Context ${tune.numCtx} · 조각 ${tune.chunkSize}자 · 예상 Ollama 호출 ${tune.plannedCalls}회 · 반대 검증 ${auditMode}${calculation}${estimate}${speed}${slow}`;
}

async function recalculateAutoTune(force=false){
  if(!SYSTEM_INFO){
    const cached = readCachedSystemInfo();
    SYSTEM_INFO = cached?.info || browserSystemInfo();
    SYSTEM_INFO_AT = Number(cached?.at || Date.now());
  }
  if(force) await loadSystemInfo();
  if(!$('autoTune').checked && !force) return ACTIVE_TUNE;
  const startedAt = monotonicNow();
  const tune = computeAutoTune();
  tune.calculationMs = Math.max(0, monotonicNow() - startedAt);
  applyAutoTune(tune);
  return tune;
}

function currentTune(){
  if(EFFECTIVE_TUNE) return EFFECTIVE_TUNE;
  if(ACTIVE_TUNE && $('autoTune').checked && !MANUAL_UNLOCKED) return ACTIVE_TUNE;
  const inputs = getInputs();
  const chunkSize = Number($('chunkSize').value || 4000);
  const depth = selectedDepth();
  const overlap = depth === 'auto' ? 120 : (depth === 'deep' ? 180 : 200);
  const chunks = chunkTextSmart(inputs.sermon, chunkSize, overlap).length || 1;
  const separateAudit = $('auditReview').checked;
  return {
    numCtx:Number($('numCtx').value || 6144),
    numPredict:Number($('numPredict').value || 1250),
    evidenceOut:Math.min(540, Math.max(350, Math.round(Number($('numPredict').value || 1250) * 0.4))),
    chunkSize,
    integratedAudit:depth !== 'auto',
    separateAudit,
    overlap,
    threads:Math.max(2, Math.min(8, Number(SYSTEM_INFO?.cpu_count || navigator.hardwareConcurrency || 4))),
    plannedCalls:chunks + 1 + (separateAudit ? 1 : 0),
    chunkCount:chunks,
    performanceProfile:getPerformanceProfile(inputs.model)
  };
}

function toggleManualSettings(){
  MANUAL_UNLOCKED = !MANUAL_UNLOCKED;
  $('autoTune').checked = !MANUAL_UNLOCKED;
  for(const id of ['numCtx','numPredict','chunkSize']){
    const element = $(id);
    if(MANUAL_UNLOCKED) element.removeAttribute('readonly');
    else element.setAttribute('readonly', '');
  }
  $('auditReview').disabled = !MANUAL_UNLOCKED;
  $('progressText').textContent = MANUAL_UNLOCKED ? '수동 설정이 열렸습니다. 호출 수가 늘어나면 분석 시간이 크게 증가할 수 있습니다.' : '호출 예산 자동 최적화로 돌아왔습니다.';
  if(!MANUAL_UNLOCKED) recalculateAutoTune(false);
}

let autoTuneScheduled = false;
function scheduleAutoTune(){
  if(!$('autoTune').checked || MANUAL_UNLOCKED || autoTuneScheduled) return;
  autoTuneScheduled = true;
  const run = () => {
    autoTuneScheduled = false;
    recalculateAutoTune(false);
  };
  if(globalThis.queueMicrotask) globalThis.queueMicrotask(run);
  else Promise.resolve().then(run);
}

function beginProgress(totalCalls, model){
  const profile = getPerformanceProfile(model);
  RUN_STATE = {startedAt:Date.now(),totalCalls,completedCalls:0,durations:[],callMetrics:[],currentStage:'준비 중',profileSeconds:Number(profile?.avgSeconds || 0),timer:null};
  RUN_STATE.timer = setInterval(renderProgressClock, 1000);
  renderProgressClock();
}

function setProgressStage(stage){
  if(!RUN_STATE) return;
  RUN_STATE.currentStage = stage;
  $('progressText').textContent = stage;
  $('bar').classList.add('working');
  renderProgressClock();
}

function completeProgressCall(elapsedSeconds, success=true, stage='', response=null){
  if(!RUN_STATE) return;
  RUN_STATE.completedCalls += 1;
  if(success) RUN_STATE.durations.push(elapsedSeconds);
  const evalSeconds = Number(response?.eval_duration || 0) / 1e9;
  const evalCount = Number(response?.eval_count || 0);
  RUN_STATE.callMetrics.push({
    stage:stage || RUN_STATE.currentStage,
    elapsedSeconds:Math.round(elapsedSeconds * 10) / 10,
    success:Boolean(success),
    evalCount,
    tokensPerSecond:evalSeconds > 0 ? Math.round((evalCount / evalSeconds) * 10) / 10 : 0
  });
  renderProgressClock();
}

function renderProgressClock(){
  if(!RUN_STATE) return;
  const elapsed = (Date.now() - RUN_STATE.startedAt) / 1000;
  const completed = RUN_STATE.completedCalls;
  const remainingCalls = Math.max(0, RUN_STATE.totalCalls - completed);
  const measuredAverage = RUN_STATE.durations.length ? RUN_STATE.durations.reduce((sum, value) => sum + value, 0) / RUN_STATE.durations.length : 0;
  const estimatePerCall = measuredAverage || RUN_STATE.profileSeconds || 0;
  const remaining = estimatePerCall ? estimatePerCall * remainingCalls : NaN;
  const percent = RUN_STATE.totalCalls ? Math.min(98, Math.round((completed / RUN_STATE.totalCalls) * 100)) : 0;
  $('bar').style.width = `${percent}%`;
  $('progressCall').textContent = `${completed} / ${RUN_STATE.totalCalls} 호출 완료`;
  $('progressElapsed').textContent = `경과 ${formatDuration(elapsed)}`;
  $('progressRemaining').textContent = `예상 남음 ${formatDuration(remaining)}`;
  const profile = getPerformanceProfile(getInputs().model);
  $('progressSpeed').textContent = profile?.tokensPerSecond ? `모델 ${profile.tokensPerSecond} tok/s` : '속도 측정 중';
}

function finishProgress(message){
  if(!RUN_STATE) return;
  clearInterval(RUN_STATE.timer);
  RUN_STATE.completedCalls = RUN_STATE.totalCalls;
  $('bar').classList.remove('working');
  $('bar').style.width = '100%';
  $('progressText').textContent = message;
  renderProgressClock();
}

function stopProgress(message){
  if(RUN_STATE?.timer) clearInterval(RUN_STATE.timer);
  $('bar').classList.remove('working');
  $('progressText').textContent = message;
}

function setBusy(busy, cancellable=false){
  IS_BUSY = busy;
  if(busy){
    CONTROL_STATES = new Map([...document.querySelectorAll('input,select,textarea')].map(el=>[el,el.disabled]));
    CONTROL_STATES.forEach((_value,el)=>{el.disabled=true;});
  }else{
    CONTROL_STATES.forEach((value,el)=>{el.disabled=value;});CONTROL_STATES.clear();
  }
  document.querySelectorAll('button').forEach((button) => {button.disabled = busy;});
  $('cancelBtn').disabled = !(busy && cancellable);
}

async function cancelAnalysis(){
  CANCELLED = true;
  PASSAGE_JOB?.controller?.abort();
  PREVIOUS_JOB?.controller?.abort();
  $('progressText').textContent = '현재 Ollama 호출을 중단하는 중입니다...';
  if(ACTIVE_REQUEST_ID){
    try{await api('/api/cancel', {request_id:ACTIVE_REQUEST_ID});}catch(_error){}
  }
}

function buildMessages(system, user){
  return [{role:'system',content:`/no_think\n${system}`},{role:'user',content:`/no_think\n${user}`}];
}

function cleanJsonText(value){
  return String(value || '')
    .replace(/^\uFEFF/, '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
}

function looksLikeJsonKeyAt(text, start){
  if(text[start] !== '"') return false;
  let escaped = false;
  for(let index=start + 1; index<text.length; index+=1){
    const char = text[index];
    if(escaped){escaped = false;continue;}
    if(char === '\\'){escaped = true;continue;}
    if(char === '"'){
      let next = index + 1;
      while(next < text.length && /\s/.test(text[next])) next += 1;
      return text[next] === ':';
    }
  }
  return false;
}

function repairJsonStringTokens(text){
  let output = '';
  let inString = false;
  for(let index=0; index<text.length; index+=1){
    const char = text[index];
    if(!inString){
      output += char;
      if(char === '"') inString = true;
      continue;
    }
    if(char === '\\'){
      const next = text[index + 1];
      if(next && /["\\/bfnrtu]/.test(next)){
        output += char + next;
        index += 1;
      }else{
        output += '\\\\';
      }
      continue;
    }
    if(char === '\n'){output += '\\n';continue;}
    if(char === '\r'){output += '\\r';continue;}
    if(char === '\t'){output += '\\t';continue;}
    if(char.charCodeAt(0) < 0x20){
      output += `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
      continue;
    }
    if(char === '"'){
      let nextIndex = index + 1;
      while(nextIndex < text.length && /\s/.test(text[nextIndex])) nextIndex += 1;
      const next = text[nextIndex];
      const closesString = nextIndex >= text.length
        || [',',':','}',']','{','['].includes(next)
        || (next === '"' && looksLikeJsonKeyAt(text, nextIndex));
      if(closesString){
        output += char;
        inString = false;
      }else{
        output += '\\"';
      }
      continue;
    }
    output += char;
  }
  return output;
}

function previousNonWhitespace(text, start){
  let index = start;
  while(index >= 0 && /\s/.test(text[index])) index -= 1;
  return index;
}

function nextNonWhitespace(text, start){
  let index = start;
  while(index < text.length && /\s/.test(text[index])) index += 1;
  return index;
}

function isJsonValueEnd(text, index){
  if(index < 0) return false;
  const char = text[index];
  if(['"','}',']'].includes(char) || /\d/.test(char)) return true;
  const prefix = text.slice(Math.max(0, index - 4), index + 1);
  return /(?:true|false|null)$/.test(prefix);
}

function repairJsonCommas(text){
  const insertions = new Set();
  const removals = new Set();
  let inString = false;
  let escaped = false;
  for(let index=0; index<text.length; index+=1){
    const char = text[index];
    if(inString){
      if(escaped){escaped = false;continue;}
      if(char === '\\'){escaped = true;continue;}
      if(char === '"') inString = false;
      continue;
    }
    if(char === '"'){
      const previous = previousNonWhitespace(text, index - 1);
      if(isJsonValueEnd(text, previous)) insertions.add(index);
      inString = true;
      continue;
    }
    if(char === '{' || char === '['){
      const previous = previousNonWhitespace(text, index - 1);
      if(isJsonValueEnd(text, previous)) insertions.add(index);
      continue;
    }
    if(char === ','){
      const next = nextNonWhitespace(text, index + 1);
      if(text[next] === '}' || text[next] === ']') removals.add(index);
    }
  }
  if(!insertions.size && !removals.size) return text;
  let output = '';
  for(let index=0; index<text.length; index+=1){
    if(insertions.has(index)) output += ',';
    if(!removals.has(index)) output += text[index];
  }
  return output;
}

function repairJsonSyntax(text){
  return repairJsonCommas(repairJsonStringTokens(text));
}

function jsonErrorLocation(error, text){
  const message = String(error?.message || '');
  const positionMatch = message.match(/position\s+(\d+)/i);
  const lineMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  let position = positionMatch ? Number(positionMatch[1]) : null;
  let line = lineMatch ? Number(lineMatch[1]) : null;
  let column = lineMatch ? Number(lineMatch[2]) : null;
  if(Number.isInteger(position) && (!line || !column)){
    const before = String(text || '').slice(0, position);
    line = before.split('\n').length;
    column = position - before.lastIndexOf('\n');
  }
  return {position,line,column};
}

function parseJsonResilient(value){
  const cleaned = cleanJsonText(value);
  const firstObject = cleaned.indexOf('{');
  const lastObject = cleaned.lastIndexOf('}');
  const firstArray = cleaned.indexOf('[');
  const lastArray = cleaned.lastIndexOf(']');
  const extractedObject = firstObject >= 0 && lastObject > firstObject ? cleaned.slice(firstObject, lastObject + 1) : '';
  const extractedArray = firstArray >= 0 && lastArray > firstArray ? cleaned.slice(firstArray, lastArray + 1) : '';
  const bases = [...new Set([cleaned, extractedObject, extractedArray].filter(Boolean))];
  let lastError = null;
  let lastText = cleaned;
  for(const base of bases){
    try{
      const data = JSON.parse(base);
      if(data && typeof data === 'object') return {data,repaired:base !== cleaned,method:base === cleaned ? 'direct' : 'object-extraction'};
    }catch(error){lastError = error;lastText = base;}
    const repaired = repairJsonSyntax(base);
    if(repaired !== base){
      try{
        const data = JSON.parse(repaired);
        if(data && typeof data === 'object') return {data,repaired:true,method:'local-syntax-repair'};
      }catch(error){lastError = error;lastText = repaired;}
    }
  }
  const location = jsonErrorLocation(lastError, lastText);
  const locationText = location.line && location.column ? ` (${location.line}행 ${location.column}열)` : '';
  const error = new Error(`Ollama JSON 문법 오류${locationText}`);
  error.jsonStructure = true;
  error.jsonLocation = location;
  error.parserMessage = short(lastError?.message || 'JSON object not found', 240);
  throw error;
}

function jsonRetryPrompt(user){
  return `${user}\n\n[JSON 문법 재요청 — 1회]\n이전 응답은 JSON 문법 검증을 통과하지 못했습니다. 같은 판정을 처음부터 다시 작성하되 JSON 객체 하나만 출력하십시오. 속성 사이의 쉼표를 빠뜨리지 말고, 문자열 내부의 큰따옴표는 \\"로 이스케이프하며, 모든 배열과 객체를 완전히 닫으십시오. 설명문·코드펜스·추론 과정은 출력하지 마십시오.`;
}

async function callChat(model, system, user, options, stage, expectJson=true, track=true){
  if(CANCELLED) throw Object.assign(new Error('사용자가 분석을 중단했습니다.'), {cancelled:true});
  const tune = currentTune();
  const maxAttempts = expectJson ? 2 : 1;
  let firstJsonError = null;
  for(let attempt=0; attempt<maxAttempts; attempt+=1){
    if(CANCELLED) throw Object.assign(new Error('사용자가 분석을 중단했습니다.'), {cancelled:true});
    const retrying = attempt > 0;
    const attemptStage = retrying ? `${stage} · JSON 문법 재요청 1/1` : stage;
    if(retrying && RUN_STATE) RUN_STATE.totalCalls += 1;
    if(track) setProgressStage(attemptStage);
    const requestId = makeRequestId();
    ACTIVE_REQUEST_ID = requestId;
    const started = performance.now();
    let success = false;
    let responseMeta = null;
    try{
      const basePredict = Number(options.num_predict || tune.numPredict);
      const retryPredict = Math.min(2048, Math.max(basePredict + 256, Math.ceil(basePredict * 1.35)));
      const payload = {
        _request_id:requestId,
        model,
        messages:buildMessages(system, retrying ? jsonRetryPrompt(user) : user),
        keep_alive:'2m',
        think:false,
        stream:true,
        options:{temperature:0,seed:CONSISTENCY_SEED,top_p:1,repeat_penalty:expectJson ? 1 : 1.05,num_ctx:Number(options.num_ctx || tune.numCtx),num_predict:retrying ? retryPredict : basePredict,num_thread:Number(tune.threads || 6)}
      };
      if(expectJson) payload.format = 'json';
      if(tune.numGpu === 0) payload.options.num_gpu = 0;
      const response = await api('/api/chat', payload);
      responseMeta = response;
      const elapsedSeconds = (performance.now() - started) / 1000;
      recordPerformance(model, response, elapsedSeconds);
      const content = String(response.message?.content || response.response || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if(!content) throw new Error(`Ollama 응답이 비었습니다(done_reason=${response.done_reason || 'unknown'}).`);
      if(!expectJson){success = true;return content;}
      const parsed = parseJsonResilient(content);
      if(parsed.repaired){
        JSON_RECOVERY_LOG.push({stage,method:parsed.method,result:'success'});
      }
      if(retrying){
        JSON_RECOVERY_LOG.push({stage,method:'model-json-retry',result:'success'});
      }
      success = true;
      return parsed.data;
    }catch(error){
      if(error.cancelled || CANCELLED){error.cancelled = true;throw error;}
      if(error.jsonStructure && responseMeta?.done_reason) error.doneReason = String(responseMeta.done_reason);
      if(expectJson && error.jsonStructure && !retrying){
        firstJsonError = error;
        JSON_RECOVERY_LOG.push({stage,method:'model-json-retry',result:'requested',location:error.jsonLocation || null});
        continue;
      }
      error.analysisStage = stage;
      if(expectJson && error.jsonStructure && retrying){
        error.message = `JSON 문법 재요청 1회 후에도 구조화 응답을 해석하지 못했습니다${error.jsonLocation?.line ? ` (${error.jsonLocation.line}행 ${error.jsonLocation.column}열)` : ''}.`;
        error.jsonRetryAttempted = true;
        error.firstJsonLocation = firstJsonError?.jsonLocation || null;
        error.firstDoneReason = firstJsonError?.doneReason || '';
      }
      throw error;
    }finally{
      const elapsedSeconds = (performance.now() - started) / 1000;
      if(track) completeProgressCall(elapsedSeconds, success, attemptStage, responseMeta);
      if(ACTIVE_REQUEST_ID === requestId) ACTIVE_REQUEST_ID = '';
    }
  }
  throw new Error(`${stage} 구조화 응답을 얻지 못했습니다.`);
}

function basicSystemPrompt(){
  return `당신은 보수적 개혁주의·장로교 전통과 강해설교 원리를 따르는 증거 우선 설교 비평자입니다.
입력에 없는 성경 인물·장절·상징·예표·교리 관계를 만들지 마십시오.
단어가 없다는 사실만으로 교리 오류라고 단정하지 말고, 명시적 오류·설명 부족·단순 미언급·필수 내용 누락·사실확인 필요를 구분하십시오.
이전 본문이나 본문 원문이 미입력이면 그 사실 자체를 감점하지 마십시오.
타 종교·타인의 주장·가상 반론·예화를 설교자의 승인이나 교리 주장으로 바꾸어 읽지 마십시오.
참석자·화자 표기가 있으면 프로그램이 지정한 발화량 최다 설교자만 설교자로 보고, 다른 참석자의 발언은 설교자 주장으로 사용하지 마십시오.
설교자의 직접 주장과 권면만 교리 오류의 부정 근거로 사용할 수 있습니다.
JSON 문자열 안에서 큰따옴표가 필요하면 반드시 \\"로 이스케이프하고, 속성 사이의 쉼표와 모든 닫는 괄호를 빠뜨리지 마십시오.
내부 추론 과정은 출력하지 말고, 요청된 JSON만 출력하십시오.`;
}

function evidencePrompt(chunk, index, total, inputs, speakerProfile){
  const currentTextState = inputs.currentText
    ? `입력됨 (${inputs.currentText.length}자, 해시 ${hashString(inputs.currentText)})`
    : '미입력';
  const currentText = inputs.currentText ? clipText(inputs.currentText, 2200) : '(미입력)';
  return `전체 설교의 ${index}/${total} 구간에서 이후 평가에 사용할 직접 근거만 추출하십시오.

[프로그램이 확정한 입력 상태 — 변경·추측 금지]
설교 전문: 입력됨 (${inputs.sermon.length}자)
오늘 본문 원문: ${currentTextState}
화자 판정: ${speakerProfileSummary(speakerProfile)}

[설교 정보]
제목: ${inputs.title || '(미입력)'}
대상: ${inputs.audience}
설교 유형: ${inputs.sermonType}
본문 범위: ${inputs.textRange || '(미입력)'}

[오늘 본문 원문]
${currentText}

[절대 규칙]
1. quote는 아래 구간에 실제로 연속해서 존재하는 문장을 그대로 복사하십시오. 요약·의역·맞춤법 교정 금지.
2. 최대 5개만 고르십시오. 같은 뜻의 중복 문장은 제외하고 가능한 한 서로 다른 평가 항목을 포함하며 note는 80자 이내 한 문장으로 쓰십시오.
3. criterion은 지정된 ID 중 하나만 사용하십시오.
4. issue_type은 strength | explicit_error | insufficient_explanation | omission | required_omission | fact_check | mixed | none 중 하나입니다.
5. 단순 교리 용어 미언급은 omission이며, 설교 주제상 반드시 필요하다는 근거가 있을 때만 required_omission입니다.
6. 예수 이름 등장만으로 복음 중심 강점으로 분류하지 마십시오.
7. 성령 언급 횟수만으로 삼위일체 약점으로 분류하지 마십시오.
8. role은 PREACHER_ASSERTION | PREACHER_APPLICATION | SCRIPTURE_QUOTE | OTHER_VIEW | OTHER_PARTICIPANT | ILLUSTRATION | QUESTION | UNCERTAIN 중 하나입니다.
9. 이슬람·유교·타 교파·타인의 구원관을 소개하거나 비교하는 문장은 OTHER_VIEW입니다. 설교자가 명시적으로 승인하지 않았다면 caution으로 분류하지 마십시오.
10. severity는 1~3입니다. 명시적이고 중대한 근거만 3을 사용하십시오.
11. 참석자 표기가 있으면 위 화자 판정의 발화량 최다 설교자만 설교자로 취급하고 나머지는 OTHER_PARTICIPANT로 표시하십시오.
12. 오늘 본문 원문이 입력된 경우 text_fidelity와 exegesis 근거는 원문과 설교 구간을 실제로 대조해서 추출하십시오. 입력되었다는 사실을 미입력으로 바꾸지 마십시오.

[평가 항목 ID]
text_fidelity, exegesis, gospel, reformed, christocentric, trinitarian, law_gospel, application, pastoral, structure

[JSON 형식]
{"evidence":[{"quote":"구간의 정확한 원문","criterion":"gospel","signal":"positive","role":"PREACHER_ASSERTION","severity":2,"issue_type":"strength","note":"검토 이유 한 문장","confidence":"HIGH"}]}

[설교 구간]
${chunk}`;
}

function canonicalQuote(sermon, rawQuote){
  const quote = String(rawQuote || '').trim();
  if(quote.length < 6 || quote.length > 500) return null;
  if(sermon.includes(quote)) return quote;
  const parts = quote.split(/\s+/).filter(Boolean);
  if(!parts.length) return null;
  const escaped = parts.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  try{
    const match = sermon.match(new RegExp(escaped.join('\\s+'), 'u'));
    return match ? match[0] : null;
  }catch(_error){return null;}
}

function locateQuote(sermon, quote){
  const start = String(sermon || '').indexOf(String(quote || ''));
  if(start < 0) return {start:-1,end:-1,before:'',after:''};
  const end = start + quote.length;
  return {
    start,
    end,
    before:String(sermon).slice(Math.max(0, start - 100), start).replace(/\s+/g, ' ').trim(),
    after:String(sermon).slice(end, Math.min(String(sermon).length, end + 100)).replace(/\s+/g, ' ').trim()
  };
}

function normalizeConfidence(value){
  const normalized = String(value || '').toUpperCase();
  return ['HIGH','MEDIUM','LOW'].includes(normalized) ? normalized : 'LOW';
}

function validateEvidence(rawEntries, sermon, existing=[], speakerProfile=null){
  const valid = [];
  const seen = new Set(existing.map((item) => `${item.criterion}|${item.quote.replace(/\s+/g, ' ')}`));
  const allowedSignal = new Set(['positive','caution','neutral']);
  for(const raw of Array.isArray(rawEntries) ? rawEntries : []){
    const criterion = String(raw?.criterion || '').trim();
    if(!CRITERION_IDS.has(criterion)) continue;
    const quote = canonicalQuote(sermon, raw?.quote);
    if(!quote) continue;
    const key = `${criterion}|${quote.replace(/\s+/g, ' ')}`;
    if(seen.has(key)) continue;
    seen.add(key);
    let issueType = Object.hasOwn(ISSUE_LABELS, raw?.issue_type) ? raw.issue_type : 'none';
    let role = EVIDENCE_ROLES.has(raw?.role) ? raw.role : 'UNCERTAIN';
    let signal = allowedSignal.has(raw?.signal) ? raw.signal : 'neutral';
    const location = locateQuote(sermon, quote);
    const speaker = speakerAtPosition(speakerProfile, location.start);
    const isPrimarySpeaker = !speakerProfile?.detected || !speaker || speaker === speakerProfile.primarySpeaker;
    if(speakerProfile?.detected && speaker && !isPrimarySpeaker) role = 'OTHER_PARTICIPANT';
    if(speakerProfile?.detected && isPrimarySpeaker && role === 'OTHER_PARTICIPANT') role = 'UNCERTAIN';
    if(signal === 'caution' && THEOLOGICAL_CRITERIA.has(criterion) && !PREACHER_NEGATIVE_ROLES.has(role)){
      signal = 'neutral';
      issueType = 'none';
    }
    valid.push({
      id:'',quote,criterion,signal,role,severity:clamp(Math.round(raw?.severity || 1), 1, 3),issueType,
      note:short(raw?.note || '', 140),confidence:normalizeConfidence(raw?.confidence),
      speaker:speaker || (speakerProfile?.detected ? '화자 판정 불가' : '설교자'),
      isPrimarySpeaker,
      charStart:location.start,charEnd:location.end,before:location.before,after:location.after
    });
  }
  return valid;
}

function assignEvidenceIds(evidence){
  return evidence.map((item, index) => ({...item,id:`E${String(index + 1).padStart(3, '0')}`}));
}

function selectEvidenceForAssessment(evidence, maxTotal=20){
  const confidenceRank = {HIGH:3,MEDIUM:2,LOW:1};
  const signalRank = {caution:3,positive:2,neutral:1};
  const groups = new Map(RUBRIC.map((item) => [item.id, []]));
  evidence.forEach((item) => groups.get(item.criterion)?.push(item));
  const selected = [];
  for(const rubric of RUBRIC){
    const group = groups.get(rubric.id) || [];
    group.sort((a,b) => (confidenceRank[b.confidence] - confidenceRank[a.confidence]) || (signalRank[b.signal] - signalRank[a.signal]));
    selected.push(...group.slice(0, 2));
  }
  const first = RUBRIC.map(r=>selected.find(e=>e.criterion===r.id)).filter(Boolean);
  return [...first,...selected.filter(e=>!first.includes(e))].slice(0, maxTotal);
}

function compactEvidence(evidence){
  return evidence.map((item) => ({
    id:item.id,criterion:item.criterion,signal:item.signal,role:item.role,severity:item.severity,
    speaker:item.speaker,is_primary_speaker:item.isPrimarySpeaker,
    issue_type:item.issueType,confidence:item.confidence,char_range:[item.charStart,item.charEnd],
    before:clipText(item.before, 100),quote:clipText(item.quote, 220),after:clipText(item.after, 100),note:clipText(item.note, 100)
  }));
}

function evidenceCanScore(item, criterion){
  if(!item || item.criterion !== criterion || item.role === 'OTHER_PARTICIPANT') return false;
  if(item.signal === 'caution') return PREACHER_NEGATIVE_ROLES.has(item.role);
  if(item.signal !== 'positive') return false;
  if(PREACHER_POSITIVE_ROLES.has(item.role)) return true;
  return item.role === 'SCRIPTURE_QUOTE' && ['text_fidelity','exegesis'].includes(criterion);
}

function eligibleEvidenceForCriterion(evidence, criterion){
  return evidence.filter((item) => evidenceCanScore(item, criterion)).slice(0, 2);
}

function issueTypeFromSignals(pos, neg, fallback='none'){
  if(pos > 0 && neg > 0) return 'mixed';
  if(pos > 0) return 'strength';
  if(neg > 0){
    return ['explicit_error','insufficient_explanation','required_omission','fact_check'].includes(fallback)
      ? fallback
      : 'insufficient_explanation';
  }
  return 'none';
}

function criterionPromptExample(rubric, evidence, local){
  const candidates = eligibleEvidenceForCriterion(evidence, rubric.id);
  const pos = candidates.filter((item) => item.signal === 'positive').reduce((sum, item) => sum + item.severity, 0);
  const neg = candidates.filter((item) => item.signal === 'caution').reduce((sum, item) => sum + item.severity, 0);
  if(candidates.length && (pos > 0 || neg > 0)){
    return {
      status:'ASSESSED',pos:clamp(pos,0,9),neg:clamp(neg,0,9),confidence:candidates[0].confidence,
      evidence_ids:candidates.map((item) => item.id),
      issue_type:issueTypeFromSignals(pos, neg, candidates.find((item) => item.signal === 'caution')?.issueType),
      rationale:`${candidates.map((item) => item.id).join(', ')} 직접 근거를 기준으로 판정`
    };
  }
  const currentTextRequired = !local.hasCurrentText && ['text_fidelity','exegesis'].includes(rubric.id);
  return {
    status:'INSUFFICIENT_EVIDENCE',pos:0,neg:0,confidence:'LOW',evidence_ids:[],issue_type:'none',
    rationale:currentTextRequired ? '오늘 본문 원문 미입력' : '이 항목을 판정할 검증된 직접 근거 부족'
  };
}

function assessmentPrompt(inputs, local, evidence, integratedAudit=false){
  const currentText = inputs.currentText ? clipText(inputs.currentText, 2600) : '(미입력 — 미입력 자체는 감점 금지)';
  const previousText = inputs.previousText ? clipText(inputs.previousText, 1400) : '(미입력 — 평가 불가, 감점 금지)';
  const evidenceIdMap = RUBRIC.map((rubric) => {
    const ids = eligibleEvidenceForCriterion(evidence, rubric.id).map((item) => item.id);
    return `${rubric.id}: ${ids.join(', ') || '(점수화 가능한 ID 없음)'}`;
  }).join('\n');
  const criteriaExample = Object.fromEntries(RUBRIC.map((rubric) => [rubric.id, criterionPromptExample(rubric, evidence, local)]));
  const cautionExample = evidence.find((item) => item.signal === 'caution' && evidenceCanScore(item, item.criterion));
  const outputExample = {
    criteria:criteriaExample,
    recommendations:cautionExample ? [{criterion:cautionExample.criterion,evidence_ids:[cautionExample.id],text:`${cautionExample.id} 근거의 표현을 더 정확하게 점검`}] : [],
    rewrite_examples:[],
    counter_check_deleted_claims:[]
  };
  const counterCheckPolicy = integratedAudit
    ? '통합 반대 검증 포함: 1차 판정을 스스로 다시 검사하고, 근거가 판정을 지지하지 않거나 단순 미언급·평가 불가·타 관점 오독에 해당하는 주장을 최종 JSON에서 삭제 또는 완화하십시오.'
    : '추가 반대 검증 없음: 아래의 결정론적 근거 검증 규칙만 엄격히 적용하십시오.';
  return `검증을 통과한 직접 근거만 사용하여 10개 항목을 통합 판정하십시오. 최종 점수는 프로그램이 계산하므로 점수를 쓰지 마십시오.

[프로그램이 확정한 입력 상태 — AI가 변경·추측·부정할 수 없음]
설교 전문: 입력됨 (${local.sermonLength}자)
오늘 본문 원문: ${local.hasCurrentText ? `입력됨 (${local.currentTextLength}자, 해시 ${local.currentTextHash})` : '미입력'}
이전 본문: ${local.hasPreviousText ? `입력됨 (${local.previousTextLength}자, 해시 ${local.previousTextHash})` : '미입력'}
화자 판정: ${speakerProfileSummary(local.speakerProfile)}
오늘 본문 원문 미입력을 '설교문 미입력' 또는 '설교 내용 없음'이라고 표현하지 마십시오.

[반대 검증 정책]
${counterCheckPolicy}

[설교 메타]
제목: ${inputs.title || '(미입력)'}
대상: ${inputs.audience}
유형: ${inputs.sermonType}
본문 범위: ${inputs.textRange || '(미입력)'}
본문 사용 방식: ${inputs.textUsage}
오늘 본문 원문: ${currentText}
이전 본문: ${previousText}
감지된 성경 표기: ${local.refs.join(', ') || '(없음)'}

[검증된 직접 근거 JSON]
${JSON.stringify(compactEvidence(evidence))}

[항목별로 사용할 수 있는 실제 근거 ID — 다른 항목 ID 사용 금지]
${evidenceIdMap}

[판정 규칙]
1. status는 ASSESSED | NOT_APPLICABLE | INSUFFICIENT_EVIDENCE 중 하나입니다.
2. ASSESSED는 반드시 위 항목별 허용 ID가 하나 이상 있어야 합니다. 다른 항목 ID나 예시용 가상 ID를 쓰지 마십시오.
3. pos와 neg는 0~9입니다. 사용한 근거의 severity 합계를 넘지 마십시오.
4. issue_type은 strength | explicit_error | insufficient_explanation | omission | required_omission | fact_check | mixed | none 중 하나입니다.
5. 본문 미입력, 성령 단어 부족, 교리 용어 미언급만으로 neg를 올리지 마십시오.
6. omission은 감점하지 않는 단순 미언급입니다. required_omission만 설교 주제상 필요한 이유가 직접 입증될 때 neg에 반영합니다.
7. 장점과 약점은 서로 모순되지 않게 판정하십시오.
8. rewrite_examples의 evidence_id는 caution인 설교자 직접 발언 ID여야 하며 revised는 원래 의미를 보존하며 더 정확하게 고친 문장이어야 합니다. 확정 약점이 없으면 빈 배열입니다.
9. OTHER_VIEW·OTHER_PARTICIPANT·SCRIPTURE_QUOTE·ILLUSTRATION·QUESTION·UNCERTAIN은 설교자의 교리 오류를 입증하지 않습니다. 설교자의 명시적 승인 문장이 별도로 있을 때만 오류로 판단하십시오.
10. 오늘 본문 원문이 미입력이면 text_fidelity와 exegesis는 INSUFFICIENT_EVIDENCE이며 pos=0, neg=0, evidence_ids=[]입니다.
11. 오늘 본문 원문이 입력됨으로 표시되면 미입력·없음·제공되지 않음이라고 쓰지 마십시오. 대조 근거가 부족하면 '원문은 입력되었으나 직접 근거 부족'이라고 정확히 쓰십시오.
12. 프로그램이 지정한 발화량 최다 설교자만 설교자로 평가하고, OTHER_PARTICIPANT 발언은 강점·약점·수정 문장 근거에서 제외하십시오.
13. 전체 총평에서 실제 입력된 설교 전문이나 본문 원문을 없다고 말하지 마십시오.
14. recommendations는 {criterion,evidence_ids,text} 객체이며 해당 항목의 caution 근거가 있을 때만 작성하십시오.
15. 통합 반대 검증에서 삭제·완화한 내용만 counter_check_deleted_claims에 짧게 기록하십시오.
16. 각 rationale은 100자 이내 한 문장, recommendations는 최대 4개, rewrite_examples는 최대 2개로 제한하십시오.
17. overall_summary와 limitations는 출력하지 마십시오. 프로그램이 검증된 최종 항목만으로 직접 생성합니다.

[반드시 모든 항목을 포함할 JSON 형식]
${JSON.stringify(outputExample)}`;
}

function auditPrompt(evidence, rawAssessment){
  const sample = evidence.find((item) => evidenceCanScore(item, item.criterion));
  const adjustmentExample = sample
    ? [{criterion:sample.criterion,status:'ASSESSED',pos:sample.signal === 'positive' ? sample.severity : 0,neg:sample.signal === 'caution' ? sample.severity : 0,confidence:sample.confidence,evidence_ids:[sample.id],issue_type:sample.issueType,rationale:'직접 근거에 맞춘 조정'}]
    : [];
  return `다음 1차 판정을 반대 검증하십시오. 직접 근거 ID가 실제로 판정을 지지하지 않거나, 단순 미언급을 오류로 취급하거나, 평가 불가를 감점하거나, OTHER_VIEW를 설교자의 주장으로 오독한 항목만 조정하십시오.

[검증된 근거]
${JSON.stringify(compactEvidence(evidence))}

[1차 판정]
${JSON.stringify(rawAssessment)}

[JSON 형식]
${JSON.stringify({adjustments:adjustmentExample,deleted_claims:[]})}

조정할 항목이 없으면 adjustments는 빈 배열로 출력하십시오.`;
}

function applyAudit(rawAssessment, audit, evidenceMap){
  if(!rawAssessment?.criteria || !Array.isArray(audit?.adjustments)) return rawAssessment;
  for(const adjustment of audit.adjustments){
    const id = String(adjustment?.criterion || '');
    if(!CRITERION_IDS.has(id)) continue;
    const evidenceIds = (Array.isArray(adjustment.evidence_ids) ? adjustment.evidence_ids : []).filter((evidenceId) => {
      const item = evidenceMap.get(evidenceId);
      return item?.criterion === id && evidenceCanScore(item, id);
    });
    const status = ['ASSESSED','NOT_APPLICABLE','INSUFFICIENT_EVIDENCE'].includes(adjustment.status) ? adjustment.status : rawAssessment.criteria[id]?.status;
    if(status === 'ASSESSED' && evidenceIds.length === 0) continue;
    rawAssessment.criteria[id] = {...(rawAssessment.criteria[id] || {}),...adjustment,status,evidence_ids:evidenceIds};
  }
  return rawAssessment;
}

function claimsCurrentTextMissing(value){
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return /(?:오늘\s*)?본문(?:\s*원문)?(?:은|는|이|가)?[^.!?\n]{0,32}(?:미입력|입력되지|제공되지|누락|부재|없(?:음|습니다|다|어))/i.test(text);
}

function deterministicOverallSummary(criteria, local, coverage){
  const items = Object.values(criteria);
  const assessed = items.filter((item) => item.status === 'ASSESSED');
  const strengths = assessed.filter((item) => item.pos > 0).map((item) => item.name);
  const weaknesses = assessed.filter((item) => item.neg > 0).map((item) => item.name);
  const sentences = [`설교 전문 ${Number(local?.sermonLength || 0).toLocaleString()}자를 분석했습니다.`];
  sentences.push(assessed.length
    ? `검증된 직접 근거로 확정한 항목은 ${assessed.map((item) => item.name).join(', ')}입니다.`
    : '검증된 직접 근거로 확정할 수 있는 평가 항목이 없어 점수를 유보했습니다.');
  if(strengths.length || weaknesses.length){
    const parts = [];
    if(strengths.length) parts.push(`확정 강점은 ${strengths.join(', ')}`);
    if(weaknesses.length) parts.push(`확정 약점은 ${weaknesses.join(', ')}`);
    sentences.push(`${parts.join('이며, ')}입니다.`);
  }
  if(coverage < 75) sentences.push('나머지 항목은 직접 근거가 부족하거나 적용 대상이 아니어서 총점에서 제외했습니다.');
  return short(sentences.slice(0, 4).join(' '), 1000);
}

function normalizeAssessment(rawAssessment, evidence, audit=null, local=null){
  const evidenceMap = new Map(evidence.map((item) => [item.id, item]));
  const criteria = {};
  let weighted = 0;
  let assessedWeight = 0;
  let evidenceRelinkedCount = 0;
  for(const rubric of RUBRIC){
    const raw = rawAssessment?.criteria?.[rubric.id] || {};
    let status = ['ASSESSED','NOT_APPLICABLE','INSUFFICIENT_EVIDENCE'].includes(raw.status) ? raw.status : 'INSUFFICIENT_EVIDENCE';
    const rawEvidenceIds = [...new Set((Array.isArray(raw.evidence_ids) ? raw.evidence_ids : []).map((id) => String(id || '').trim()).filter(Boolean))];
    let evidenceIds = rawEvidenceIds.filter((id) => evidenceCanScore(evidenceMap.get(id), rubric.id));
    const candidates = eligibleEvidenceForCriterion(evidence, rubric.id);
    const requiresCurrentText = !local?.hasCurrentText && ['text_fidelity','exegesis'].includes(rubric.id);
    const currentTextCriterion = ['text_fidelity','exegesis'].includes(rubric.id);
    const falseMissingClaim = Boolean(local?.hasCurrentText && currentTextCriterion && claimsCurrentTextMissing(raw.rationale));
    const rawPos = clamp(raw.pos, 0, 9);
    const rawNeg = clamp(raw.neg, 0, 9);
    if(requiresCurrentText){
      status = 'INSUFFICIENT_EVIDENCE';
      evidenceIds = [];
    }else if((status === 'ASSESSED' || rawPos > 0 || rawNeg > 0) && !evidenceIds.length && candidates.length){
      const directionMatched = candidates.filter((item) => (rawPos > 0 && item.signal === 'positive') || (rawNeg > 0 && item.signal === 'caution'));
      evidenceIds = (directionMatched.length ? directionMatched : candidates).map((item) => item.id);
      status = 'ASSESSED';
      evidenceRelinkedCount += evidenceIds.length;
    }
    if(falseMissingClaim && status === 'NOT_APPLICABLE') status = evidenceIds.length ? 'ASSESSED' : 'INSUFFICIENT_EVIDENCE';
    if(status === 'ASSESSED' && !evidenceIds.length) status = 'INSUFFICIENT_EVIDENCE';
    const usedEvidence = evidenceIds.map((id) => evidenceMap.get(id)).filter(Boolean);
    const positiveSupport = usedEvidence.filter((item) => item.signal === 'positive' && evidenceCanScore(item, rubric.id)).reduce((sum, item) => sum + clamp(item.severity, 1, 3), 0);
    const negativeSupport = usedEvidence.filter((item) => item.signal === 'caution' && PREACHER_NEGATIVE_ROLES.has(item.role)).reduce((sum, item) => sum + clamp(item.severity, 1, 3), 0);
    let pos = status === 'ASSESSED' ? Math.min(rawPos, positiveSupport) : 0;
    let neg = status === 'ASSESSED' ? Math.min(rawNeg, negativeSupport) : 0;
    let confidence = status === 'ASSESSED' ? normalizeConfidence(raw.confidence) : 'LOW';
    let issueType = Object.hasOwn(ISSUE_LABELS, raw.issue_type) ? raw.issue_type : 'none';
    if(issueType === 'omission') neg = 0;
    if(status === 'ASSESSED' && pos === 0 && neg === 0){
      status = 'INSUFFICIENT_EVIDENCE';
      evidenceIds = [];
    }
    if(status === 'ASSESSED') issueType = issueTypeFromSignals(pos, neg, issueType);
    else{
      pos = 0;
      neg = 0;
      evidenceIds = [];
      confidence = 'LOW';
      issueType = status === 'NOT_APPLICABLE' ? 'omission' : 'none';
    }
    const score = status === 'ASSESSED' ? clamp(Math.round(78 + (pos * 3) - (neg * 5)), 35, 96) : null;
    let rationale = String(raw.rationale || '').trim();
    if(status === 'ASSESSED'){
      if(falseMissingClaim || !rationale) rationale = `${evidenceIds.join(', ')} 검증 근거를 기준으로 판정했습니다.`;
    }else if(requiresCurrentText){
      rationale = '설교 전문은 입력되었으나 오늘 본문 원문이 없어 원문 대조 판정을 유보합니다.';
    }else if(status === 'NOT_APPLICABLE'){
      rationale = '설교 주제상 필수 평가 항목으로 확정할 직접 근거가 없어 평가에서 제외합니다.';
    }else if(local?.hasCurrentText && currentTextCriterion){
      rationale = `오늘 본문 원문 ${local.currentTextLength.toLocaleString()}자는 입력되었으나 이 항목을 확정할 직접 근거가 부족합니다.`;
    }else{
      rationale = '검증된 직접 근거가 부족해 판정을 유보합니다.';
    }
    criteria[rubric.id] = {id:rubric.id,name:rubric.name,weight:rubric.weight,status,score,pos,neg,confidence,evidenceIds,issueType,rationale:short(rationale, 360)};
    if(score !== null){weighted += score * rubric.weight;assessedWeight += rubric.weight;}
  }
  const coverage = Math.round(assessedWeight);
  const totalScore = coverage >= 35 && assessedWeight ? Math.round(weighted / assessedWeight) : null;
  const scoreState = coverage >= 75 ? '근거 충분' : (coverage >= 50 ? '근거 혼합' : '잠정 평가');
  let verdict = '점수 확정 유보';
  if(totalScore !== null) verdict = totalScore >= 85 ? '사용 가능' : (totalScore >= 75 ? '소폭 수정 후 사용' : (totalScore >= 65 ? '수정 후 사용' : (totalScore >= 50 ? '대폭 수정 후 사용' : '사용 전 재작성 권고')));
  const rewriteExamples = (Array.isArray(rawAssessment?.rewrite_examples) ? rawAssessment.rewrite_examples : []).filter((item) => {
    const source = evidenceMap.get(item?.evidence_id);
    const criterion = source ? criteria[source.criterion] : null;
    const revised = String(item?.revised || '').trim();
    const maxLength = source ? Math.max(source.quote.length * 2, source.quote.length + 80) : 0;
    return source && source.signal === 'caution' && PREACHER_NEGATIVE_ROLES.has(source.role)
      && criterion?.status === 'ASSESSED' && criterion.neg > 0 && criterion.evidenceIds.includes(source.id)
      && revised.length >= 6 && revised.length <= maxLength && revised !== source.quote.trim();
  }).slice(0, 3).map((item) => ({evidenceId:item.evidence_id,revised:String(item.revised).trim(),purpose:short(item.purpose || '', 160)}));
  const safeRecommendations = (Array.isArray(rawAssessment?.recommendations) ? rawAssessment.recommendations : []).filter((item) => {
    if(!item || typeof item !== 'object' || !CRITERION_IDS.has(item.criterion)) return false;
    const criterion = criteria[item.criterion];
    const ids = (Array.isArray(item.evidence_ids) ? item.evidence_ids : []).filter((id) => criterion?.evidenceIds.includes(id));
    return criterion?.status === 'ASSESSED' && criterion.neg > 0 && ids.length && String(item.text || '').trim();
  }).slice(0, 4).map((item) => short(item.text, 300));
  if(!safeRecommendations.length){
    Object.values(criteria).filter((item) => item.status === 'ASSESSED' && item.neg > 0).slice(0, 4).forEach((item) => {
      safeRecommendations.push(`[${item.evidenceIds.join(', ')}] ${item.name}: ${item.rationale} 해당 표현을 우선 점검하십시오.`);
    });
  }
  const insufficientNames = Object.values(criteria).filter((item) => item.status === 'INSUFFICIENT_EVIDENCE').map((item) => item.name);
  const notApplicableNames = Object.values(criteria).filter((item) => item.status === 'NOT_APPLICABLE').map((item) => item.name);
  const safeLimitations = [];
  if(insufficientNames.length) safeLimitations.push(`직접 근거 부족으로 판정을 유보한 항목: ${insufficientNames.join(', ')}`);
  if(notApplicableNames.length) safeLimitations.push(`설교 주제상 평가에서 제외한 항목: ${notApplicableNames.join(', ')}`);
  return {
    overallSummary:deterministicOverallSummary(criteria, local, coverage),
    criteria,totalScore,coverage,scoreState,verdict,assessedWeight,
    recommendations:safeRecommendations,
    rewriteExamples,
    limitations:safeLimitations,
    evidenceRelinkedCount,
    auditDeleted:[
      ...(Array.isArray(rawAssessment?.counter_check_deleted_claims) ? rawAssessment.counter_check_deleted_claims : []),
      ...(Array.isArray(audit?.deleted_claims) ? audit.deleted_claims : [])
    ].map((item) => short(item, 260)).filter(Boolean).slice(0, 8)
  };
}

function evidenceLines(criterion, evidenceMap, limit=3){
  const lines = criterion.evidenceIds.slice(0, limit).map((id) => {
    const evidence = evidenceMap.get(id);
    const location = Number.isInteger(evidence?.charStart) && evidence.charStart >= 0 ? ` · 원문 ${evidence.charStart + 1}~${evidence.charEnd}자` : '';
    const speaker = evidence?.speaker ? ` · 화자 ${evidence.speaker}` : '';
    return evidence ? `- [${id}] ${ROLE_LABELS[evidence.role] || '화자 불명확'}${speaker}${location} · “${evidence.quote}”` : '';
  }).filter(Boolean);
  return lines.length ? lines.join('\n') : '- 검증된 직접 인용 없음';
}

function criterionNarrative(criterion, evidenceMap){
  const score = criterion.score === null ? STATUS_LABELS[criterion.status] : `${criterion.score}점`;
  return `### ${criterion.name} — ${score}\n- 판정 유형: ${ISSUE_LABELS[criterion.issueType] || '해당 없음'}\n- 근거 상태: ${STATUS_LABELS[criterion.status]} · 확신도 ${criterion.confidence}\n- 판단: ${criterion.rationale}\n${evidenceLines(criterion, evidenceMap)}`;
}

function buildFinalReport(result){
  const {inputs, local, tune, assessment, evidence, modelInfo, runtime} = result;
  const evidenceMap = new Map(evidence.map((item) => [item.id, item]));
  const criteria = Object.values(assessment.criteria);
  const strengths = criteria.filter((item) => item.status === 'ASSESSED' && item.pos > 0).sort((a,b) => (b.pos - a.pos) || ((b.score || 0) - (a.score || 0))).slice(0, 5);
  const weaknesses = criteria.filter((item) => item.status === 'ASSESSED' && item.neg > 0).sort((a,b) => (b.neg - a.neg) || ((a.score || 100) - (b.score || 100))).slice(0, 5);
  const scoreText = assessment.totalScore === null ? '확정 유보' : String(assessment.totalScore);
  const digest = modelInfo?.digest ? modelInfo.digest.slice(0, 16) : '확인 불가';
  const allCalls = runtime.callMetrics || [];
  const successfulCalls = allCalls.filter((item) => item.success);
  const averageCallSeconds = allCalls.length ? allCalls.reduce((sum, item) => sum + item.elapsedSeconds, 0) / allCalls.length : 0;
  const extractionSeconds = allCalls.filter((item) => item.stage.includes('직접 근거 추출')).reduce((sum, item) => sum + item.elapsedSeconds, 0);
  const assessmentSeconds = allCalls.filter((item) => item.stage.includes('통합 판정')).reduce((sum, item) => sum + item.elapsedSeconds, 0);
  const auditSeconds = allCalls.filter((item) => item.stage.includes('반대 검증')).reduce((sum, item) => sum + item.elapsedSeconds, 0);
  const retrySeconds = allCalls.filter((item) => item.stage.includes('JSON 문법 재요청')).reduce((sum, item) => sum + item.elapsedSeconds, 0);
  const measuredSpeeds = successfulCalls.map((item) => item.tokensPerSecond).filter((value) => value > 0);
  const averageTokensPerSecond = measuredSpeeds.length ? Math.round((measuredSpeeds.reduce((sum, value) => sum + value, 0) / measuredSpeeds.length) * 10) / 10 : 0;
  const recoveryLog = Array.isArray(runtime.jsonRecovery) ? runtime.jsonRecovery : [];
  const localRepairs = recoveryLog.filter((item) => item.method === 'local-syntax-repair' && item.result === 'success').length;
  const modelRetries = recoveryLog.filter((item) => item.method === 'model-json-retry' && item.result === 'success').length;
  const jsonRecoveryText = localRepairs || modelRetries ? `로컬 문법 복구 ${localRepairs}회 · 모델 재요청 성공 ${modelRetries}회` : '필요 없음';
  const scoreRows = RUBRIC.map((rubric) => {
    const item = assessment.criteria[rubric.id];
    return `| ${item.name} | ${item.score === null ? STATUS_LABELS[item.status] : `${item.score}점`} | ${ISSUE_LABELS[item.issueType]} | ${item.confidence} | ${markdownCell(item.rationale)} |`;
  }).join('\n');
  const strengthText = strengths.length ? strengths.map((item, index) => `#### ${index + 1}. ${item.name}\n- 판단: ${item.rationale}\n- 점수 신호: 강점 ${item.pos} / 약점 ${item.neg}\n${evidenceLines(item, evidenceMap, 2)}`).join('\n\n') : '검증된 직접 근거로 확정할 장점이 없습니다.';
  const weaknessText = weaknesses.length ? weaknesses.map((item, index) => `#### ${index + 1}. ${item.name} — ${ISSUE_LABELS[item.issueType]}\n- 판단: ${item.rationale}\n- 점수 신호: 강점 ${item.pos} / 약점 ${item.neg}\n${evidenceLines(item, evidenceMap, 2)}`).join('\n\n') : '검증된 직접 근거로 확정할 약점이 없습니다.';
  const recommendationText = assessment.recommendations.length ? assessment.recommendations.map((item, index) => `${index + 1}. ${item}`).join('\n') : '1. 검증된 약점 근거가 없어 수정 지침을 임의 생성하지 않았습니다.';
  const rewriteText = assessment.rewriteExamples.length ? assessment.rewriteExamples.map((item, index) => {
    const original = evidenceMap.get(item.evidenceId)?.quote || '';
    return `${index + 1}. 원문 [${item.evidenceId}]: “${original}”\n   - 수정안: “${item.revised}”\n   - 목적: ${item.purpose || '표현의 신학적·논리적 정확성 강화'}`;
  }).join('\n') : '검증된 원문과 연결된 수정 문장 예시가 없어 임의로 만들지 않았습니다.';
  const automaticLimitations = [];
  if(!local.hasCurrentText) automaticLimitations.push('오늘 본문 원문이 입력되지 않아 본문 충실성과 주해의 일부 판단이 제한됩니다. 미입력 자체는 감점하지 않았습니다.');
  if(!local.hasPreviousText) automaticLimitations.push('이전 본문이 입력되지 않아 이전 본문 연결은 평가 불가이며 감점하지 않았습니다.');
  if(result.extractionFailures) automaticLimitations.push(`증거 추출 ${result.extractionFailures}개 구간에서 구조화 응답을 얻지 못해 직접 근거 범위가 줄었습니다.`);
  if(modelRetries) automaticLimitations.push(`JSON 문법 재요청 ${modelRetries}회가 발생해 분석 시간이 ${formatDuration(retrySeconds)} 늘어났습니다.`);
  const limitations = [...new Set([...assessment.limitations, ...automaticLimitations])];
  let auditText = '- 자동 속도 균형 모드에서는 결정론적 근거 검증만 적용하고 AI 반대 검증 호출은 생략했습니다.';
  if(tune.integratedAudit){
    auditText = assessment.auditDeleted.length
      ? assessment.auditDeleted.map((item) => `- ${item}`).join('\n')
      : '- 통합 판정 안에서 반대 검증을 수행했으며 추가로 삭제할 과잉 판정은 없었습니다.';
  }
  if(tune.separateAudit){
    auditText += '\n- 사용자가 선택한 독립 반대 검증을 1회 추가 수행했습니다.';
  }
  return `# ${inputs.title || '설교'} 분석 요약
- 버전: ${APP_VERSION}
- 평가 기준: ${RUBRIC_VERSION}
- 프롬프트 버전: ${PROMPT_VERSION}
- 파이프라인: ${PIPELINE_VERSION}
- 분석 시각: ${local.analyzedAt}
- 최종 점수: ${scoreText}
- 최종 판정: ${assessment.verdict}
- 점수 상태: ${assessment.scoreState}
- 직접 근거 평가 범위: 전체 가중치의 ${assessment.coverage}%
- 사용 모델: ${inputs.model}
- 모델 다이제스트: ${digest}
- 입력 해시: ${local.inputHash}
- 설교 전문: 입력됨 (${local.sermonLength.toLocaleString()}자)
- 오늘 본문 원문: ${local.hasCurrentText ? `입력됨 (${local.currentTextLength.toLocaleString()}자 · 해시 ${local.currentTextHash})` : '미입력 — 원문 대조 항목은 점수 제외'}
- 이전 본문: ${local.hasPreviousText ? `입력됨 (${local.previousTextLength.toLocaleString()}자 · 해시 ${local.previousTextHash})` : '미입력 — 이전 본문 연결은 점수 제외'}
- 설교자 판정: ${local.speakerProfile?.detected ? `${local.speakerProfile.primarySpeaker} — 발화량 최다 ${Math.round(local.speakerProfile.primaryShare * 100)}%` : '참석자 표기 없음 — 전문 전체를 설교자 발언으로 처리'}
- 참석자 발화 비율: ${local.speakerProfile?.detected ? local.speakerProfile.speakers.map((item) => `${item.name} ${Math.round(item.share * 100)}% (${item.chars.toLocaleString()}자)`).join(' · ') : '해당 없음'}
- 일관성 설정: temperature=0, seed=${CONSISTENCY_SEED}
- 컴퓨터 설정: ${tune.capacityTier ? `${tune.capacityTier === 'high' ? '여유' : (tune.capacityTier === 'constrained' ? '절약' : '표준')} · RAM ${tune.totalRam}GB/사용 가능 ${tune.availableRam}GB · CPU ${tune.cores}스레드` : '수동 설정'}
- 자동 최적화: Context ${tune.numCtx}, 조각 ${tune.chunkSize}, Ollama 호출 ${runtime.completedCalls}/${runtime.plannedCalls}${runtime.plannedCalls > runtime.basePlannedCalls ? ` (기본 ${runtime.basePlannedCalls}회 + 재요청 ${runtime.plannedCalls - runtime.basePlannedCalls}회)` : ''}, 반대 검증 ${tune.integratedAudit ? '통합 포함' : '생략'}${tune.separateAudit ? ' + 독립 1회' : ''}
- 검증된 직접 근거: ${evidence.length}개 · 항목별 근거 ID 자동 재연결 ${assessment.evidenceRelinkedCount || 0}개
- 실제 분석 시간: ${formatDuration(runtime.elapsedSeconds)}
- JSON 구조 복구: ${jsonRecoveryText}
- 단계별 시간: 근거 추출 ${formatDuration(extractionSeconds)}, 통합 판정 ${formatDuration(assessmentSeconds)}${tune.separateAudit ? `, 독립 반대 검증 ${formatDuration(auditSeconds)}` : ''}${retrySeconds ? ` · 재요청 시간 ${formatDuration(retrySeconds)}(단계 시간에 포함)` : ''}
- 실제 호출당 평균: ${formatDuration(averageCallSeconds)}${averageTokensPerSecond ? ` · 성공 응답 평균 ${averageTokensPerSecond} tok/s` : ''}
- 예상 설교 시간: ${local.estimatedMinutes}분

# 개혁신학 설교 비평 최종 보고서

## 1. 핵심 총평
${assessment.overallSummary}

## 2. 근거 우선 최종 점수표
| 항목 | 점수/상태 | 판정 유형 | 확신도 | 이유 |
|---|---:|---|---|---|
${scoreRows}

평가 제외 및 근거 부족 항목은 총점 가중치에서 제외했습니다. 입력 누락이나 단순 교리 용어 미언급을 임의의 64점·82점으로 환산하지 않았습니다. 타 관점 소개·성경 인용·예화는 설교자의 명시적 승인 근거가 없으면 교리 오류 감점에 사용하지 않았습니다.

## 3. 장점 TOP 5
${strengthText}

## 4. 약점·위험 TOP 5
${weaknessText}

## 5. 본문·문맥·주해 평가
${criterionNarrative(assessment.criteria.text_fidelity, evidenceMap)}

${criterionNarrative(assessment.criteria.exegesis, evidenceMap)}

## 6. 복음·그리스도 중심성
${criterionNarrative(assessment.criteria.gospel, evidenceMap)}

${criterionNarrative(assessment.criteria.christocentric, evidenceMap)}

## 7. 개혁주의 신학 검토
${criterionNarrative(assessment.criteria.reformed, evidenceMap)}

## 8. 삼위일체·율법과 복음
${criterionNarrative(assessment.criteria.trinitarian, evidenceMap)}

${criterionNarrative(assessment.criteria.law_gospel, evidenceMap)}

## 9. 적용·목회·설교 구조
${criterionNarrative(assessment.criteria.application, evidenceMap)}

${criterionNarrative(assessment.criteria.pastoral, evidenceMap)}

${criterionNarrative(assessment.criteria.structure, evidenceMap)}

## 10. 반대 검증으로 삭제·완화된 판단
${auditText}

## 11. 다음 설교를 위한 우선 수정 지침
${recommendationText}

## 12. 검증된 원문에 근거한 수정 문장 예시
${rewriteText}

## 13. 평가 한계
${limitations.length ? limitations.map((item) => `- ${item}`).join('\n') : '- 현재 입력과 직접 근거 범위 안에서 별도의 평가 한계가 확인되지 않았습니다.'}`;
}

function renderInputSummary(local){
  const speaker = local.speakerProfile?.detected ? `${local.speakerProfile.primarySpeaker} ${Math.round(local.speakerProfile.primaryShare * 100)}%` : '전문 전체';
  $('inputSummary').innerHTML = `<div class="summaryMetric"><b>${local.wordCount.toLocaleString()}</b><span>어절</span></div><div class="summaryMetric"><b>${local.estimatedMinutes}</b><span>예상 설교 분</span></div><div class="summaryMetric"><b>${local.refs.length}</b><span>성경 표기</span></div><div class="summaryMetric"><b>${local.currentTextLength.toLocaleString()}</b><span>오늘 본문 원문 글자</span></div><div class="summaryMetric"><b>${escapeHtml(speaker)}</b><span>발화량 최다 설교자</span></div>`;
}

function renderScoreGrid(result){
  const wrap = $('scoreGrid');
  wrap.innerHTML = '';
  for(const rubric of RUBRIC){
    const item = result.assessment.criteria[rubric.id];
    const box = document.createElement('div');
    box.className = 'scoreBox';
    const value = item.score === null ? STATUS_LABELS[item.status] : `${item.score}점`;
    const width = item.score === null ? 0 : item.score;
    const evidence = item.evidenceIds.slice(0, 2).map((id) => {
      const found = result.evidence.find((entry) => entry.id === id);
      return found ? `<span class="pill">${id}</span> ${escapeHtml(short(found.quote, 100))}` : '';
    }).filter(Boolean).join('<br>') || '<span class="small">검증된 직접 인용 없음</span>';
    box.innerHTML = `<b><span>${escapeHtml(item.name)}</span><span>${escapeHtml(value)}</span></b><div class="meter"><div style="width:${width}%"></div></div><div class="small">${escapeHtml(ISSUE_LABELS[item.issueType])} · 확신도 ${escapeHtml(item.confidence)}</div><p>${escapeHtml(item.rationale)}</p><div class="evidence">${evidence}</div>`;
    wrap.appendChild(box);
  }
}

function renderVisualSummary(result){
  const assessment = result.assessment;
  const assessed = Object.values(assessment.criteria).filter((item) => item.score !== null);
  const high = assessed.filter((item) => item.score >= 85).length;
  const low = assessed.filter((item) => item.score < 65).length;
  const scoreText = assessment.totalScore === null ? '유보' : assessment.totalScore;
  const bars = RUBRIC.map((rubric) => {
    const item = assessment.criteria[rubric.id];
    const width = item.score === null ? 0 : item.score;
    return `<div class="barRow"><div class="barLabel">${escapeHtml(item.name)}</div><div class="barTrack ${item.score === null ? 'notAssessed' : ''}"><div class="barFill" style="width:${width}%"></div></div><div class="barValue">${item.score === null ? '제외' : item.score}</div></div>`;
  }).join('');
  $('visualSummary').innerHTML = `<div class="vTop"><div class="vMetric"><div class="k">최종 점수</div><div class="v">${scoreText}</div><div class="small">${escapeHtml(assessment.verdict)}</div></div><div class="vMetric"><div class="k">직접 근거 범위</div><div class="v">${assessment.coverage}%</div><div class="small">${escapeHtml(assessment.scoreState)}</div></div><div class="vMetric"><div class="k">강점 항목</div><div class="v">${high}</div><div class="small">85점 이상</div></div><div class="vMetric"><div class="k">중점 보완</div><div class="v">${low}</div><div class="small">65점 미만</div></div></div><div class="vPanel"><h3>평가 항목별 점수</h3><div class="barList">${bars}</div><div class="noteBox">회색 항목은 낮은 점수가 아니라 평가 제외 또는 근거 부족입니다. 총점 계산에서도 제외됩니다.</div></div>`;
}

function renderCompletedResult(result, cacheMessage=''){
  LAST_RESULT = result;
  renderInputSummary(result.local);
  renderScoreGrid(result);
  renderVisualSummary(result);
  $('scoreHeadline').textContent = result.assessment.totalScore === null ? '점수 확정 유보' : `${result.assessment.totalScore}점`;
  $('metaLine').textContent = `${result.assessment.verdict} · ${result.assessment.scoreState} · 직접 근거 ${result.assessment.coverage}% · 검증 인용 ${result.evidence.length}개${cacheMessage ? ` · ${cacheMessage}` : ''}`;
  $('report').textContent = result.finalReport;
}

function analysisSignature(inputs, local, tune, modelInfo){
  return hashString(stableStringify({appVersion:APP_VERSION,rubricVersion:RUBRIC_VERSION,promptVersion:PROMPT_VERSION,pipelineVersion:PIPELINE_VERSION,doctrineVersion:inputs.doctrineVersion,useDoctrine:inputs.useDoctrine,seed:CONSISTENCY_SEED,model:inputs.model,modelDigest:modelInfo?.digest || '',depth:inputs.analysisDepth,tune:{numCtx:tune.numCtx,numPredict:tune.numPredict,chunkSize:tune.chunkSize,numGpu:tune.numGpu,integratedAudit:tune.integratedAudit,separateAudit:tune.separateAudit},inputHash:local.inputHash}));
}

function getCache(signature){
  try{return JSON.parse(localStorage.getItem(CACHE_PREFIX + signature) || 'null');}catch(_error){return null;}
}

function setCache(signature, result){
  try{localStorage.setItem(CACHE_PREFIX + signature, JSON.stringify(result));}catch(_error){}
}

function clearConsistencyCache(){
  const keys = [];
  for(let index=0; index<localStorage.length; index+=1){const key = localStorage.key(index);if(key?.startsWith(CACHE_PREFIX)) keys.push(key);}
  keys.forEach((key) => localStorage.removeItem(key));
  $('progressText').textContent = `동일 입력 확정 결과 ${keys.length}개를 초기화했습니다.`;
}

function readHistory(){
  try{return JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');}catch(_error){return [];}
}

function saveHistory(result){
  const history = readHistory();
  history.unshift({at:new Date().toISOString(),title:result.inputs.title || '무제',score:result.assessment.totalScore,verdict:result.assessment.verdict,result});
  try{localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 12)));}catch(_error){}
  renderHistory();
}

function renderHistory(){
  const history = readHistory();
  const box = $('history');
  box.innerHTML = history.length ? '' : '<div class="small">아직 저장된 분석 기록이 없습니다.</div>';
  history.slice(0, 8).forEach((item, index) => {
    const div = document.createElement('div');
    div.className = 'historyItem';
    div.innerHTML = `<b>${escapeHtml(item.title)}</b> <span class="pill">${item.score === null ? '점수 유보' : `${item.score}점`}</span><br><span class="small">${new Date(item.at).toLocaleString()} · ${escapeHtml(item.verdict || '')}</span><br><button class="secondary" onclick="loadHistory(${index})">보고서·차트 열기</button>`;
    box.appendChild(div);
  });
}

function loadHistory(index){const item = readHistory()[index];if(item?.result) renderCompletedResult(item.result, '기록 복원');}
function clearHistory(){if(confirm('저장된 분석 기록을 삭제할까요?')){localStorage.removeItem(HISTORY_KEY);renderHistory();}}

function download(name, text, type='text/plain;charset=utf-8'){
  const blob = new Blob([text], {type});
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
}

function downloadMd(){download(`sermon-critic-local-${Date.now()}.md`, $('report').textContent || '');}
function downloadJson(){if(!LAST_RESULT&&!LAST_FAILURE){alert('먼저 분석을 실행하세요.');return;}download(`sermon-critic-local-${Date.now()}.json`, JSON.stringify(LAST_RESULT||LAST_FAILURE, null, 2), 'application/json;charset=utf-8');}

function exportCsv(){
  const history = readHistory();
  const rows = ['date,title,score,verdict,evidence_coverage'];
  history.forEach((item) => {const result = item.result;rows.push(`"${item.at}","${String(item.title).replace(/"/g, '""')}",${item.score ?? ''},"${String(item.verdict || '').replace(/"/g, '""')}",${result?.assessment?.coverage ?? ''}`);});
  download('sermon-critic-local-history.csv', rows.join('\n'), 'text/csv;charset=utf-8');
}

async function checkOllama(){
  try{
    const health = await api('/api/health');
    let rawModels = [];
    if(Array.isArray(health.models)) rawModels = health.models;
    else if(Array.isArray(health.models?.models)) rawModels = health.models.models;
    else if(health.models && typeof health.models === 'object') rawModels = Object.values(health.models);
    MODEL_CATALOG = rawModels.map(normalizeModelEntry).filter(Boolean);
    const names = [...new Set(MODEL_CATALOG.map((item) => modelText(item?.name)).filter(Boolean))];
    const installedModels = names.length ? names.join(', ') : '(없음)';
    $('ollamaStatus').textContent = health.ok ? `Ollama 연결됨 · 설치 모델: ${installedModels}` : 'Ollama가 실행 중이 아닙니다. Ollama를 설치하거나 실행하세요.';
    return health;
  }catch(error){$('ollamaStatus').textContent = `Ollama 확인 실패: ${readableError(error)}`;return null;}
}

async function pullModel(){
  const model = $('model').value.trim() || DEFAULT_MODEL;
  setBusy(true);
  $('progressText').textContent = `${model} 설치·업데이트 중입니다.`;
  try{const result = await api('/api/pull', {model});$('progressText').textContent = result.ok ? `${model} 설치 완료` : `설치 실패: ${result.stderr || result.stdout || result.error}`;await checkOllama();await recalculateAutoTune(false);}
  catch(error){$('progressText').textContent = `설치 실패: ${error.message}`;}
  finally{setBusy(false);}
}

async function warmupModel(){
  if(IS_BUSY)return;
  const model = $('model').value.trim() || DEFAULT_MODEL;
  CANCELLED = false;
  setBusy(true, true);
  $('progressText').textContent = `${model} 모델 예열 중...`;
  try{
    ACTIVE_REQUEST_ID=makeRequestId();
    const ready=await api('/api/load',{model,_request_id:ACTIVE_REQUEST_ID,options:{num_ctx:4096,num_thread:4}});
    EFFECTIVE_TUNE={...currentTune(),numCtx:ready.options.num_ctx,threads:ready.options.num_thread,numGpu:ready.options.num_gpu};
    const result=await callChat(model,'한 문장으로만 답하십시오.','준비되었습니까?',{num_ctx:EFFECTIVE_TUNE.numCtx,num_predict:24},'모델 로딩 진단',false,false);
    $('progressText').textContent=`AI 로딩·응답 진단 완료: ${short(result,80)} · 메모리 해제`;
  }catch(error){
    $('progressText').textContent=`AI 로딩 진단 실패: ${readableError(error)} ${error.details||''}`;
    $('report').textContent=`# AI 로딩 진단 실패\n- 오류: ${readableError(error)}\n- 코드: ${error.code||'unknown'}\n- 원래 오류: ${error.details||''}\n- 조치: ${error.guidance||'Ollama 상태를 확인하세요.'}`;
  }finally{ACTIVE_REQUEST_ID='';try{await api('/api/unload',{model});}catch(_e){}EFFECTIVE_TUNE=null;setBusy(false);}
}

async function autoTuneAndAnalyze(){
  if(IS_BUSY) return;
  MANUAL_UNLOCKED = false;
  $('autoTune').checked = true;
  $('auditReview').checked = false;
  const tune = await recalculateAutoTune(false);
  $('progressText').textContent = `자동 설정 ${Number(tune?.calculationMs || 0).toFixed(1)}ms 완료 · 지금부터 Ollama 비평을 시작합니다.`;
  return analyze(tune);
}

async function analyze(precomputedTune=null){
  if(IS_BUSY) return;
  let inputs = getInputs();
  if(!inputs.sermon){alert('설교 전문을 입력하세요.');return;}
  if(inputs.sermon.length < 100){alert('정확한 분석을 위해 설교 전문을 100자 이상 입력하세요.');return;}
  CANCELLED = false;
  JSON_RECOVERY_LOG = [];
  LAST_RESULT = null;LAST_FAILURE = null;ACTIVE_DOCTRINE = [];
  if(RUN_STATE?.timer) clearInterval(RUN_STATE.timer);
  RUN_STATE = null;
  let modelTouched = false;
  setBusy(true, true);
  $('scoreHeadline').textContent = '—';$('scoreGrid').innerHTML = '';$('visualSummary').innerHTML = '';
  $('metaLine').textContent = '새 분석 준비 중 · 이전 점수를 사용하지 않습니다.';
  $('report').textContent = '분석을 준비하고 있습니다.';
  try{
    if($('autoPassage').checked && inputs.textRange && !inputs.currentText){
      $('progressText').textContent = '성경 본문 조회 중 · AI 호출 없음';
      if(!await lookupPassage())throw Object.assign(new Error($('passageStatus').textContent),{code:'bible_lookup_failed',analysisStage:'성경 본문 조회',guidance:'범위를 확인하여 다시 조회하거나 본문을 직접 입력하세요.'});
    }
    if(CANCELLED)throw Object.assign(new Error('사용자 요청으로 중단되었습니다.'),{cancelled:true});
    if($('autoPassage').checked&&$('previousRange').value.trim()&&!$('previousText').value.trim()){
      if(!await lookupPreviousPassage())throw Object.assign(new Error($('previousPassageStatus').textContent),{code:'bible_lookup_failed',analysisStage:'이전 본문 조회',guidance:'이전 본문 범위를 확인하거나 내용을 직접 입력하세요.'});
    }
    if(inputs.useDoctrine)await loadDoctrine();
    inputs = getInputs();
    $('progressText').textContent = 'AI 사전 점검 · 설치 모델과 현재 사용 가능 메모리 확인';
    const preflight = await api('/api/preflight',{model:inputs.model,num_ctx:currentTune().numCtx});
    SYSTEM_INFO=preflight.system;SYSTEM_INFO_AT=Date.now();saveCachedSystemInfo(SYSTEM_INFO);
    MODEL_CATALOG=preflight.models.map(normalizeModelEntry).filter(Boolean);
    if($('autoTune').checked&&!MANUAL_UNLOCKED)await recalculateAutoTune(false);
    const tune = {...currentTune()};
    tune.numCtx=Math.min(tune.numCtx,preflight.max_ctx);tune.threads=Math.min(tune.threads,preflight.threads);
    tune.chunkSize=Math.min(tune.chunkSize,tune.numCtx<=4096?2600:4600);
    EFFECTIVE_TUNE=tune;
    const local = localAnalyze(inputs);
    const modelInfo = getModelInfo(inputs.model);
    let signature = analysisSignature(inputs, local, tune, modelInfo);
    renderInputSummary(local);
    const cached = getCache(signature);
    if(cached?.finalReport && cached?.assessment){
      renderCompletedResult(cached, '동일 입력 캐시 재사용');
      $('bar').style.width = '100%';
      $('progressText').textContent = '동일 입력의 확정 보고서·점수·차트를 함께 복원했습니다.';
      return;
    }
    beginProgress(tune.plannedCalls, inputs.model);
    setProgressStage('0단계 · AI 모델 로딩 확인 (자동 설정 계산과 별도)');
    const loadStarted=Date.now();
    ACTIVE_REQUEST_ID=makeRequestId();modelTouched=true;
    let prepared;
    try{prepared=await api('/api/load',{model:inputs.model,_request_id:ACTIVE_REQUEST_ID,options:{num_ctx:tune.numCtx,num_thread:tune.threads}});}
    catch(error){error.analysisStage='0단계 · AI 모델 로딩';throw error;}
    finally{ACTIVE_REQUEST_ID='';}
    if(CANCELLED)throw Object.assign(new Error('사용자 요청으로 중단되었습니다.'),{cancelled:true});
    tune.numCtx=prepared.options.num_ctx;tune.threads=prepared.options.num_thread;tune.numGpu=prepared.options.num_gpu;
    tune.chunkSize=Math.min(tune.chunkSize,tune.numCtx<=4096?2600:4600);
    if(inputs.useDoctrine){
      ACTIVE_DOCTRINE=selectDoctrine(inputs.sermon+' '+inputs.currentText,tune.numCtx<=4096?2:4,tune.numCtx<=4096?900:2200);
      $('doctrineStatus').textContent=`${DOCTRINE_DB.documents.length}개 자료 중 관련 발췌 ${ACTIVE_DOCTRINE.length}개 선정 · 실제 인용은 분석 후 검증`;
    }
    signature=analysisSignature(inputs,local,tune,modelInfo);
    const preparationSeconds=(Date.now()-loadStarted)/1000;
    const chunks = chunkTextSmart(inputs.sermon, tune.chunkSize, tune.overlap);
    const totalCalls = chunks.length + 1 + (tune.separateAudit ? 1 : 0);
    RUN_STATE.totalCalls=totalCalls;
    const evidence = [];
    let extractionFailures = 0;
    let firstExtractionError=null;
    for(let index=0; index<chunks.length; index+=1){
      if(CANCELLED) throw Object.assign(new Error('사용자가 분석을 중단했습니다.'), {cancelled:true});
      try{
        const coldStart = index === 0 && !getPerformanceProfile(inputs.model);
        const stage = `1단계 · 직접 근거 추출 ${index + 1}/${chunks.length}${coldStart ? ' · 첫 모델 로딩 포함' : ''}`;
        const data = await callChat(inputs.model,basicSystemPrompt(),evidencePrompt(chunks[index], index + 1, chunks.length, inputs, local.speakerProfile),{num_ctx:tune.numCtx,num_predict:tune.evidenceOut},stage);
        evidence.push(...validateEvidence(data?.evidence, inputs.sermon, evidence, local.speakerProfile));
      }catch(error){if(error.cancelled||error.code) throw error;extractionFailures += 1;firstExtractionError ||= error;}
    }
    const verifiedEvidence = assignEvidenceIds(evidence);
    if(!verifiedEvidence.length) throw firstExtractionError || new Error('설교 원문과 대조해 검증된 직접 인용을 확보하지 못했습니다. 점수를 임의 생성하지 않습니다.');
    const assessmentEvidence = selectEvidenceForAssessment(verifiedEvidence,inputs.useDoctrine?12:20);
    const assessmentStage = tune.integratedAudit ? '2단계 · 통합 판정 + 반대 검증' : '2단계 · 근거 우선 통합 판정';
    const assessmentInput=inputs.useDoctrine?groundedAssessmentPrompt(inputs,local,assessmentEvidence,tune):assessmentPrompt(inputs, local, assessmentEvidence, tune.integratedAudit);
    let rawAssessment = await callChat(inputs.model,basicSystemPrompt(),assessmentInput,{num_ctx:tune.numCtx,num_predict:tune.numPredict+(inputs.useDoctrine?400:0)},assessmentStage);
    let audit = null;
    if(tune.separateAudit){
      audit = await callChat(inputs.model,basicSystemPrompt(),auditPrompt(assessmentEvidence, rawAssessment),{num_ctx:tune.numCtx,num_predict:480},'3단계 · 독립 반대 검증');
      rawAssessment = applyAudit(rawAssessment, audit, new Map(assessmentEvidence.map((item) => [item.id, item])));
    }
    const doctrineReferences=inputs.useDoctrine?validateDoctrineReferences(rawAssessment,assessmentEvidence):[];
    const assessment = normalizeAssessment(rawAssessment, assessmentEvidence, audit, local);
    const elapsedSeconds = (Date.now() - RUN_STATE.startedAt) / 1000;
    const result = {
      appVersion:APP_VERSION,rubricVersion:RUBRIC_VERSION,promptVersion:PROMPT_VERSION,pipelineVersion:PIPELINE_VERSION,
      inputs:{...inputs,sermon:'[보고서 파일에는 전문을 중복 저장하지 않음]'},local,
      tune:{numCtx:tune.numCtx,numPredict:tune.numPredict,evidenceOut:tune.evidenceOut,chunkSize:tune.chunkSize,integratedAudit:tune.integratedAudit,separateAudit:tune.separateAudit,capacityTier:tune.capacityTier || '',totalRam:tune.totalRam || null,availableRam:tune.availableRam || null,cores:tune.cores || null,plannedCalls:totalCalls},
      modelInfo:modelInfo ? {name:modelInfo.name,digest:modelInfo.digest,size:modelInfo.size,modified_at:modelInfo.modified_at} : {name:inputs.model,digest:''},
      evidence:assessmentEvidence,assessment,audit,extractionFailures,doctrineReferences,
      doctrine:{enabled:inputs.useDoctrine,version:inputs.doctrineVersion,selected:ACTIVE_DOCTRINE.map(c=>({id:c.id,title:c.document.title,page:c.page,sha256:c.document.sha256}))},
      modelPreparation:{seconds:preparationSeconds,recovery:prepared.recovery,options:prepared.options},
      runtime:{plannedCalls:RUN_STATE.totalCalls,basePlannedCalls:totalCalls,completedCalls:RUN_STATE.completedCalls,elapsedSeconds,callMetrics:[...(RUN_STATE.callMetrics || [])],jsonRecovery:[...JSON_RECOVERY_LOG]},finalReport:''
    };
    result.finalReport = buildFinalReport(result)+doctrineReport(doctrineReferences,inputs.useDoctrine);
    result.finalReport += `\n\n- AI 로딩 준비: ${formatDuration(preparationSeconds)} · ${prepared.recovery.map(r=>r.action).join(', ')||'재시도 없음'}\n- 성경 본문 출처: ${inputs.passageSource?`${inputs.passageSource.provider} · ${inputs.passageSource.version} · ${inputs.passageSource.reference}`:'직접 입력 또는 미입력'}`;
    renderCompletedResult(result);
    setCache(signature, result);
    saveHistory(result);
    finishProgress(`분석 완료 · ${RUN_STATE.totalCalls}회 호출 · ${formatDuration(elapsedSeconds)}`);
  }catch(error){
    if(error.cancelled || CANCELLED){
      stopProgress('분석이 사용자 요청으로 중단되었습니다. 중간 결과는 점수로 저장하지 않았습니다.');
      $('report').textContent = '# 분석 중단\n\n사용자가 분석을 중단했습니다. 불완전한 중간 결과는 최종 점수나 보고서로 저장하지 않았습니다.';
    }else{
      stopProgress(`분석 실패: ${error.message}`);
      const stageLine = error.analysisStage ? `\n- 오류 단계: ${error.analysisStage}` : '';
      const locationLine = error.jsonLocation?.line ? `\n- 문법 위치: ${error.jsonLocation.line}행 ${error.jsonLocation.column}열` : '';
      const doneReason = error.doneReason || error.firstDoneReason || '';
      const doneReasonLine = doneReason ? `\n- Ollama 종료 사유: ${doneReason}${doneReason === 'length' ? ' — 출력 상한 도달' : ''}` : '';
      const recoveryLine = error.jsonRetryAttempted ? '\n- 자동 복구: 로컬 문법 복구 실패 · JSON 재요청 1회 실패' : (error.jsonStructure ? '\n- 자동 복구: 로컬 문법 복구를 시도했습니다.' : '');
      const action = error.guidance || (error.jsonStructure
        ? '같은 입력으로 다시 실행하십시오. 반복되면 모델 예열 후 재시도하거나 분석 깊이를 자동 속도 균형으로 선택하십시오.'
        : 'Ollama 연결과 모델 설치 상태를 확인한 뒤 다시 실행하십시오.');
      $('report').textContent = `# AI 분석 실패\n\n- 버전: ${APP_VERSION}\n- 오류: ${readableError(error)}\n- 오류 코드: ${error.code || 'analysis_error'}${stageLine}${locationLine}${doneReasonLine}${recoveryLine}\n- 원래 오류: ${error.details || error.parserMessage || '(별도 상세 없음)'}\n- 처리 원칙: 실패를 임의 점수로 바꾸지 않았습니다.\n- 권장 조치: ${action}`;
      LAST_FAILURE = {appVersion:APP_VERSION,code:error.code||'analysis_error',message:readableError(error),details:error.details||'',stage:error.analysisStage||'',report:$('report').textContent};
    }
  }finally{
    ACTIVE_REQUEST_ID = '';
    if(modelTouched){try{await api('/api/unload',{model:inputs.model});}catch(error){$('report').textContent+='\n\n※ 모델 메모리 해제 요청 실패: '+readableError(error);}}
    EFFECTIVE_TUNE=null;setBusy(false);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  $('appVersion').textContent = APP_VERSION;
  $('model').value = DEFAULT_MODEL;
  $('fallback').textContent = FALLBACK_MODELS.join(' · ');
  $('analysisDepth').value = 'auto';
  $('numCtx').value = 7168;
  $('numPredict').value = 1250;
  $('chunkSize').value = 6000;
  $('auditReview').checked = false;
  $('cancelBtn').disabled = true;
  const cachedSystem = readCachedSystemInfo();
  SYSTEM_INFO = cachedSystem?.info || browserSystemInfo();
  SYSTEM_INFO_AT = Number(cachedSystem?.at || Date.now());
  recalculateAutoTune(false);
  for(const id of ['sermon','model']) $(id)?.addEventListener('input', scheduleAutoTune);
  $('analysisDepth').addEventListener('change', scheduleAutoTune);
  $('autoTune').addEventListener('change', () => {
    if($('autoTune').checked){MANUAL_UNLOCKED = false;recalculateAutoTune(false);}
    else if(!MANUAL_UNLOCKED) toggleManualSettings();
  });
  renderHistory();
  checkOllama();
  if(!cachedSystem){
    loadSystemInfo().then(() => recalculateAutoTune(false));
  }
});
