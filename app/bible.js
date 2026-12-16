/* On-demand passage lookup. No Bible text is bundled or downloaded in bulk. */
(() => {
  "use strict";
  const SOURCE = "https://www.bskorea.or.kr/bible/korbibReadpage.php";
  const BOOKS = [
    ["창세기","창","gen",50],["출애굽기","출","exo",40],["레위기","레","lev",27],["민수기","민","num",36],["신명기","신","deu",34],
    ["여호수아","수","jos",24],["사사기","삿","jdg",21],["룻기","룻","rut",4],["사무엘상","삼상","1sa",31],["사무엘하","삼하","2sa",24],
    ["열왕기상","왕상","1ki",22],["열왕기하","왕하","2ki",25],["역대상","대상","1ch",29],["역대하","대하","2ch",36],["에스라","스","ezr",10],
    ["느헤미야","느","neh",13],["에스더","에","est",10],["욥기","욥","job",42],["시편","시","psa",150],["잠언","잠","pro",31],
    ["전도서","전","ecc",12],["아가","아","sng",8],["이사야","사","isa",66],["예레미야","렘","jer",52],["예레미야애가","애","lam",5],
    ["에스겔","겔","ezk",48],["다니엘","단","dan",12],["호세아","호","hos",14],["요엘","욜","jol",3],["아모스","암","amo",9],
    ["오바댜","옵","oba",1],["요나","욘","jnh",4],["미가","미","mic",7],["나훔","나","nam",3],["하박국","합","hab",3],
    ["스바냐","습","zep",3],["학개","학","hag",2],["스가랴","슥","zec",14],["말라기","말","mal",4],["마태복음","마","mat",28],
    ["마가복음","막","mrk",16],["누가복음","눅","luk",24],["요한복음","요","jhn",21],["사도행전","행","act",28],["로마서","롬","rom",16],
    ["고린도전서","고전","1co",16],["고린도후서","고후","2co",13],["갈라디아서","갈","gal",6],["에베소서","엡","eph",6],["빌립보서","빌","php",4],
    ["골로새서","골","col",4],["데살로니가전서","살전","1th",5],["데살로니가후서","살후","2th",3],["디모데전서","딤전","1ti",6],["디모데후서","딤후","2ti",4],
    ["디도서","딛","tit",3],["빌레몬서","몬","phm",1],["히브리서","히","heb",13],["야고보서","약","jas",5],["베드로전서","벧전","1pe",5],
    ["베드로후서","벧후","2pe",3],["요한1서","요일","1jn",5],["요한2서","요이","2jn",1],["요한3서","요삼","3jn",1],["유다서","유","jud",1],["요한계시록","계","rev",22]
  ];
  const ALIASES = new Map();
  for (const b of BOOKS) for (const alias of [b[0], b[1], b[2]]) ALIASES.set(alias.toLowerCase(), b);
  for (const [a,b] of [["요한일서","요일"],["요한이서","요이"],["요한삼서","요삼"],["애가","애"],["계시록","계"]]) ALIASES.set(a, ALIASES.get(b));
  const normalize = s => String(s || "").normalize("NFKC").replace(/[‐‑–—−~～]/g,"-").replace(/\s+/g,"").toLowerCase();
  function parseReference(value) {
    const input = normalize(value);
    const alias = [...ALIASES.keys()].sort((a,b)=>b.length-a.length).find(a=>input.startsWith(a)&&/^\d/.test(input.slice(a.length)));
    if (!alias) throw new Error("성경 책 이름과 범위를 확인하세요. 예: 롬 5:13-18, 에베소서 1장 3-14절, 시 23");
    const book = ALIASES.get(alias);
    let rest = input.slice(alias.length).replace(/장(?=\d)/g,":").replace(/장/g,"").replace(/절/g,"");
    const match = rest.match(/^(\d+)(?::(\d+))?(?:-(\d+)(?::(\d+))?)?$/);
    if (!match) throw new Error("한 번에 연속된 범위를 입력하세요. 예: 롬 5:13-18 또는 롬 5:20-6:4");
    const startChapter = Number(match[1]), hasVerse = match[2] !== undefined;
    const startVerse = hasVerse ? Number(match[2]) : 1;
    let endChapter = startChapter, endVerse = hasVerse ? startVerse : null;
    if (match[3] !== undefined) {
      if (match[4] !== undefined) { endChapter=Number(match[3]);endVerse=Number(match[4]); }
      else if (hasVerse) endVerse=Number(match[3]);
      else {endChapter=Number(match[3]);endVerse=null;}
    }
    if (startChapter<1||endChapter>book[3]||endChapter<startChapter||startVerse<1||startVerse>176||endVerse!==null&&(endVerse<1||endVerse>176||endChapter===startChapter&&endVerse<startVerse)) throw new Error("존재하지 않거나 순서가 뒤집힌 장·절입니다. 입력 범위를 확인하세요.");
    if (endChapter-startChapter>=5) throw new Error("한 번에 최대 5개 장을 조회합니다. 설교 본문 범위를 줄여 주세요.");
    const label = `${book[0]} ${startChapter}${hasVerse?":"+startVerse:""}${endChapter!==startChapter?"-"+endChapter+(endVerse===null?"":":"+endVerse):endVerse!==null&&endVerse!==startVerse?"-"+endVerse:""}`;
    return {book:book[2],bookName:book[0],startChapter,startVerse,endChapter,endVerse,label};
  }
  function sourceURL(ref, chapter=ref.startChapter) {
    return SOURCE+"?"+new URLSearchParams({version:"GAE",book:ref.book,chap:String(chapter),sec:"1"});
  }
  function extractChapter(html, ref, chapter) {
    const doc = new DOMParser().parseFromString(html,"text/html");
    const root = doc.querySelector("#tdBible1"), title=doc.querySelector(".titleBg")?.textContent.replace(/\s+/g,"")||"";
    if (!root || !/^개역개정(?:판)?$/.test(root.querySelector("b")?.textContent.trim()||"")) throw new Error("개역개정 본문을 확인하지 못했습니다. 다른 역본이나 오류 페이지는 사용하지 않습니다.");
    const location=title.match(/^\[(.+?)(\d+):/), returnedBook=location&&ALIASES.get(normalize(location[1]));
    if (returnedBook?.[2]!==ref.book||Number(location?.[2])!==chapter||!new RegExp(`제\\s*${chapter}\\s*장`).test(root.querySelector(".chapNum")?.textContent||"")) throw new Error("요청한 책·장과 응답이 일치하지 않습니다. 본문을 직접 확인해 주세요.");
    const markers=[...root.querySelectorAll(".number")], verses=[];
    for (let i=0;i<markers.length;i++) {
      const num=Number(markers[i].textContent.trim());
      if (!Number.isInteger(num)||num!==i+1) throw new Error("절 번호가 누락되거나 중복되었습니다. 본문을 직접 확인해 주세요.");
      const range=doc.createRange();range.setStartAfter(markers[i]);
      if (markers[i+1]) range.setEndBefore(markers[i+1]); else range.setEnd(root,root.childNodes.length);
      const fragment=range.cloneContents();
      fragment.querySelectorAll(".comment,.D2,.smallTitle,.chapNum,script,style,button,input,select,iframe,[hidden],[style*='display:none'],[style*='display: none']").forEach(n=>n.remove());
      const text=fragment.textContent.replace(/\u00a0/g," ").replace(/\s+/g," ").trim();
      if (!text||!/[가-힣]/.test(text)) throw new Error("비어 있거나 읽을 수 없는 절이 있습니다. 본문을 직접 확인해 주세요.");
      verses.push({chapter,verse:num,text});
    }
    if (!verses.length) throw new Error("성경 제공 페이지의 형식이 달라 본문을 읽지 못했습니다.");
    return verses;
  }
  async function fetchPassage(value,{signal,fetcher=globalThis.fetch,onProgress=()=>{}}={}) {
    const ref=parseReference(value), selected=[], sources=[];
    for (let chapter=ref.startChapter;chapter<=ref.endChapter;chapter++) {
      if (signal?.aborted) throw new DOMException("조회 취소","AbortError");
      onProgress(`${ref.bookName} ${chapter}장 조회 중…`);
      const controller=new AbortController(), abort=()=>controller.abort();
      signal?.addEventListener("abort",abort,{once:true});
      const timer=setTimeout(abort,24000);
      let response,html;
      try {
        response=await fetcher("/bible-source?"+new URLSearchParams({version:"GAE",book:ref.book,chap:String(chapter),sec:"1"}),{signal:controller.signal,cache:"no-store",credentials:"omit"});
        if (!response.ok) throw new Error(`본문 서버 응답 오류 (${response.status})`);
        html=await response.text();
      } catch(e) {
        if(signal?.aborted) throw new DOMException("조회 취소","AbortError");
        throw new Error(e.name==="AbortError"?"본문 조회 시간이 초과되었습니다. 다시 시도하거나 직접 붙여 넣으세요.":"본문을 불러오지 못했습니다. 인터넷 연결을 확인하거나 직접 붙여 넣으세요.");
      } finally {clearTimeout(timer);signal?.removeEventListener("abort",abort);}
      const verses=extractChapter(html,ref,chapter),lo=chapter===ref.startChapter?ref.startVerse:1,hi=chapter===ref.endChapter&&ref.endVerse!==null?ref.endVerse:verses.length;
      if (lo>verses.length||hi>verses.length) throw new Error(`${ref.bookName} ${chapter}장은 ${verses.length}절까지입니다. 범위를 확인하세요.`);
      selected.push(...verses.filter(v=>v.verse>=lo&&v.verse<=hi));sources.push(sourceURL(ref,chapter));
    }
    return {reference:ref.label,version:"개역개정",provider:"대한성서공회",sources,verses:selected,text:selected.map(v=>`${v.chapter}:${v.verse} ${v.text}`).join("\n")};
  }
  globalThis.SermonBible=Object.freeze({parseReference,sourceURL,extractChapter,fetchPassage,bookCount:BOOKS.length});
})();

