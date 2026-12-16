# -*- coding: utf-8 -*-
"""
Local AI Reformed Sermon Critic launcher V6.4.9.
No external Python packages required.
Serves the local desktop UI and proxies requests to local Ollama.
"""
from __future__ import annotations
import argparse
import http.client
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import urllib.parse
import webbrowser
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path

# Windows Korean locale often defaults to cp949. Keep server output resilient.
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent
APP_DIR = ROOT / "app"
OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434")
CANCEL_LOCK = threading.Lock()
CANCEL_EVENTS: dict[str, threading.Event] = {}
ACTIVE_CONNECTIONS: dict[str, tuple] = {}
AI_LOCK = threading.Lock()
BIBLE_SOURCE = "https://www.bskorea.or.kr/bible/korbibReadpage.php"
BIBLE_CHAPTERS = dict(zip(
    "gen exo lev num deu jos jdg rut 1sa 2sa 1ki 2ki 1ch 2ch ezr neh est job psa pro ecc sng isa jer lam ezk dan hos jol amo oba jnh mic nam hab zep hag zec mal mat mrk luk jhn act rom 1co 2co gal eph php col 1th 2th 1ti 2ti tit phm heb jas 1pe 2pe 1jn 2jn 3jn jud rev".split(),
    [50,40,27,36,34,24,21,4,31,24,22,25,29,36,10,13,10,42,150,31,12,8,66,52,5,48,12,14,3,9,1,4,7,3,3,3,2,14,4,28,16,24,21,28,16,16,13,6,6,4,4,5,3,6,4,3,1,13,5,5,3,5,1,1,1,22],
))


class AIRequestError(Exception):
    def __init__(self, message, code="ollama_error", details="", guidance="", status=503):
        super().__init__(message)
        self.code, self.details, self.guidance, self.status = code, details, guidance, status


def error_text(value):
    if isinstance(value, dict):
        for key in ("error", "message", "detail", "reason"):
            if key in value:
                return error_text(value[key])
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
            if isinstance(parsed, dict):
                return error_text(parsed)
        except (ValueError, TypeError):
            pass
        return value.strip()
    return str(value)


def ai_error(error):
    if isinstance(error, AIRequestError):
        return error
    if isinstance(error, urllib.error.HTTPError):
        raw = error.read(16000).decode("utf-8", errors="replace") or str(error)
    else:
        raw = error_text(error)
    text = raw.lower()
    code, message, guidance = "ollama_error", "Ollama가 AI 요청을 처리하지 못했습니다.", "Ollama 확인 후 같은 모델로 다시 실행하세요."
    if re.search(r"out of memory|requires more.*memory|insufficient.*memory|not enough.*memory|memory allocation|cannot allocate|failed to allocate", text):
        code, message = "memory_insufficient", "AI 모델을 불러올 메모리가 부족합니다."
        guidance = "다른 프로그램을 종료한 뒤 다시 실행하세요. 계속 실패하면 설치된 작은 모델을 선택하세요."
    elif re.search(r"model.*not found|try pulling|no such.*model|manifest.*not.*exist", text):
        code, message = "model_missing", "선택한 AI 모델이 설치되어 있지 않습니다."
        guidance = "사용 모델 이름을 설치 목록과 맞추거나 모델 설치·업데이트 버튼을 누르세요."
    elif re.search(r"does not support chat|does not support generate|not support.*completion", text):
        code, message = "model_incompatible", "선택한 모델은 설교 비평용 대화 생성을 지원하지 않습니다."
        guidance = "설치된 대화 생성 모델을 선택하세요."
    elif re.search(r"think|thinking", text) and re.search(r"not support|unsupported|unknown|invalid", text):
        code, message = "unsupported_option", "모델 또는 Ollama 버전이 thinking 옵션을 지원하지 않습니다."
        guidance = "Ollama를 업데이트하거나 지원되는 모델을 선택하세요."
    elif isinstance(error, (TimeoutError, socket.timeout)) or "timed out" in text or "timeout" in text:
        code, message = "model_timeout", "AI 모델 로딩 또는 응답 대기 시간이 초과되었습니다."
        guidance = "Ollama 로그를 확인하고 다른 프로그램을 종료한 뒤 다시 실행하세요."
    elif re.search(r"runner|cuda|vulkan|gpu|device.*error|ggml.*error", text):
        code, message = "runner_failed", "AI 모델 실행기가 시작되지 않거나 중단되었습니다."
        guidance = "Ollama를 재시작하세요. 반복되면 Ollama와 그래픽 드라이버를 확인하세요."
    elif re.search(r"refused|cannot connect|urlopen error|10061", text):
        code, message = "ollama_unreachable", "Ollama에 연결하지 못했습니다."
        guidance = "Ollama를 실행한 뒤 Ollama 확인 버튼을 누르세요."
    elif re.search(r"eof|reset|closed|remote end|broken pipe|10054", text):
        code, message = "ollama_disconnected", "AI 처리 중 Ollama 연결이 끊어졌습니다."
        guidance = "Ollama를 재시작하고 다른 프로그램을 종료한 뒤 다시 실행하세요."
    return AIRequestError(message, code, raw[:2400], guidance)


def error_response(handler, error):
    failure = ai_error(error)
    return json_response(handler, failure.status, {
        "error": str(failure), "code": failure.code,
        "details": failure.details, "guidance": failure.guidance,
    })


def is_port_available(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def wait_for_ollama(timeout: float = 4.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(OLLAMA_URL + "/api/tags", timeout=1.0) as resp:
                return resp.status == 200
        except Exception:
            time.sleep(0.25)
    return False


def model_text(value, depth: int = 0) -> str:
    """Extract a printable model identifier from old and new Ollama tag shapes."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (int, float)):
        return str(value)
    if depth > 8:
        return ""
    if isinstance(value, dict):
        for key in ("name", "model", "id", "tag"):
            text = model_text(value.get(key), depth + 1)
            if text:
                return text
        for nested in value.values():
            if isinstance(nested, (dict, list, tuple)):
                text = model_text(nested, depth + 1)
                if text:
                    return text
    elif isinstance(value, (list, tuple)):
        for nested in value:
            text = model_text(nested, depth + 1)
            if text:
                return text
    return ""


def normalize_ollama_model(model: object):
    if not isinstance(model, dict):
        name = model_text(model)
        return {"name": name, "digest": "", "size": None, "modified_at": ""} if name else None
    name = model_text(model)
    if not name:
        return None
    nested = model.get("model") if isinstance(model.get("model"), dict) else {}
    if not nested and isinstance(model.get("name"), dict):
        nested = model.get("name")
    return {
        "name": name,
        "digest": model_text(model.get("digest")) or model_text(nested.get("digest")),
        "size": model.get("size", nested.get("size")),
        "modified_at": model_text(model.get("modified_at")) or model_text(nested.get("modified_at")),
    }


def try_start_ollama() -> None:
    if wait_for_ollama(0.7):
        return
    # Ollama Desktop on Windows usually starts a service automatically. If not,
    # attempt a background `ollama serve`. If the port is already used, Ollama will exit safely.
    try:
        subprocess.Popen(
            ["ollama", "serve"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except Exception:
        pass



def get_system_info() -> dict:
    """Return lightweight system information without external packages."""
    info = {
        "platform": sys.platform,
        "cpu_count": os.cpu_count() or 4,
        "ram_total_gb": None,
        "ram_available_gb": None,
        "measured_at": time.time(),
    }
    try:
        if os.name == "nt":
            import ctypes

            class MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                info["ram_total_gb"] = round(stat.ullTotalPhys / (1024 ** 3), 1)
                info["ram_available_gb"] = round(stat.ullAvailPhys / (1024 ** 3), 1)
                info["commit_available_gb"] = round(stat.ullAvailPageFile / (1024 ** 3), 1)
        elif hasattr(os, "sysconf"):
            page = os.sysconf("SC_PAGE_SIZE")
            total = os.sysconf("SC_PHYS_PAGES") * page
            avail = os.sysconf("SC_AVPHYS_PAGES") * page
            info["ram_total_gb"] = round(total / (1024 ** 3), 1)
            info["ram_available_gb"] = round(avail / (1024 ** 3), 1)
            if sys.platform.startswith("linux"):
                for line in Path("/proc/meminfo").read_text().splitlines():
                    if line.startswith("MemAvailable:"):
                        info["ram_available_gb"] = round(int(line.split()[1]) / (1024 ** 2), 1)
    except Exception:
        pass
    return info


def canonical_model_name(name):
    name = model_text(name)
    return name if ":" in name.rsplit("/", 1)[-1] else name + ":latest"


def preflight_model(model, requested_ctx=6144):
    data = ollama_request("/api/tags", timeout=5)
    raw = data.get("models", [])
    if isinstance(raw, dict):
        raw = list(raw.values())
    catalog = [entry for entry in (normalize_ollama_model(m) for m in raw) if entry]
    selected = next((m for m in catalog if canonical_model_name(m["name"]) == canonical_model_name(model)), None)
    if not selected:
        raise AIRequestError("선택한 AI 모델이 설치되어 있지 않습니다.", "model_missing", model,
                             "사용 모델 이름을 설치 목록과 맞추거나 모델 설치·업데이트 버튼을 누르세요.")
    resident = None
    try:
        running = ollama_request("/api/ps", timeout=3).get("models", [])
        resident = next((m for m in running if canonical_model_name(model_text(m)) == canonical_model_name(model)), None)
    except Exception:
        pass
    info = get_system_info()
    available = info.get("ram_available_gb")
    total = info.get("ram_total_gb")
    # Only a memory estimate; model file size is not its exact running footprint.
    weight_gb = float(selected.get("size") or 0) / (1024 ** 3)
    reclaimed = float((resident or {}).get("size") or 0) / (1024 ** 3)
    budget = (available + reclaimed) if available is not None else None
    max_ctx = 4096
    if budget is not None and budget >= max(12, weight_gb + 6) and (total or 0) >= 24:
        max_ctx = 6144
    if budget is not None and budget >= max(18, weight_gb + 10) and (total or 0) >= 24:
        max_ctx = 8192
    warnings = []
    if available is not None and available < 1.5:
        raise AIRequestError("사용 가능한 메모리가 너무 적어 AI 로딩을 중단했습니다.", "memory_insufficient",
                             f"사용 가능 RAM {available}GB", "다른 프로그램을 종료한 뒤 다시 실행하세요.")
    if budget is not None and weight_gb and budget < weight_gb + 2:
        warnings.append("모델 파일 크기 대비 RAM 여유가 적습니다. 실제 로딩 결과로 확인합니다.")
    if available is None:
        warnings.append("메모리를 측정하지 못해 보수적인 설정을 적용합니다.")
    return {"ok": True, "model": selected, "models": catalog, "system": info, "resident": bool(resident),
            "max_ctx": min(max_ctx, max(2048, int(requested_ctx))),
            "threads": max(1, min(6, (info.get("cpu_count") or 4) - 2)), "warnings": warnings}


def unload_model(model):
    return ollama_request("/api/generate", {"model": model, "keep_alive": 0, "stream": False}, timeout=15)


class BibleRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlsplit(newurl)
        if parsed.scheme != "https" or parsed.hostname not in {"bskorea.or.kr", "www.bskorea.or.kr"}:
            raise ValueError("성경 출처가 허용된 주소와 다릅니다.")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch_bible_chapter(query):
    params = urllib.parse.parse_qs(query, keep_blank_values=True)
    if set(params) != {"version", "book", "chap", "sec"} or any(len(v) != 1 for v in params.values()):
        raise ValueError("성경 조회 범위를 확인하세요.")
    version, book, chapter, verse = (params[k][0] for k in ("version", "book", "chap", "sec"))
    if version != "GAE" or book not in BIBLE_CHAPTERS or not chapter.isdigit() or not 1 <= int(chapter) <= BIBLE_CHAPTERS[book] or verse != "1":
        raise ValueError("지원하지 않는 역본 또는 장·절입니다.")
    url = BIBLE_SOURCE + "?" + urllib.parse.urlencode({"version": "GAE", "book": book, "chap": str(int(chapter)), "sec": "1"})
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "text/html"})
    with urllib.request.build_opener(BibleRedirect()).open(request, timeout=18) as response:
        body = response.read(1_500_001)
        if len(body) > 1_500_000:
            raise ValueError("성경 제공 페이지가 예상보다 큽니다.")
        charset = response.headers.get_content_charset() or "utf-8"
        return body.decode(charset, errors="strict")


def read_json(handler: SimpleHTTPRequestHandler):
    length = int(handler.headers.get("Content-Length", "0"))
    raw = handler.rfile.read(length) if length else b"{}"
    try:
        return json.loads(raw.decode("utf-8"))
    except Exception as e:
        raise ValueError(f"Invalid JSON: {e}")


def json_response(handler: SimpleHTTPRequestHandler, status: int, payload: dict):
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Cache-Control", "no-store")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    try:
        handler.wfile.write(data)
    except (BrokenPipeError, ConnectionResetError):
        pass


def ollama_request(path: str, payload: dict | None = None, timeout: int = 7200):
    """Regular JSON request to Ollama. Used for quick endpoints like /api/tags."""
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        OLLAMA_URL + path,
        data=data,
        headers={"Content-Type": "application/json"},
        method="GET" if data is None else "POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", errors="replace")
        return json.loads(body) if body else {}


def interrupt_connection(request_id):
    with CANCEL_LOCK:
        active = ACTIVE_CONNECTIONS.get(request_id)
    if not active:
        return
    connection, response = active
    sock = connection.sock
    if sock is None and response is not None:
        try:
            sock = response.fp.raw._sock
        except AttributeError:
            pass
    if sock is not None:
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass


def ollama_stream_request(path, payload, timeout=600, cancel_event=None, request_id=""):
    """Preserve Ollama errors and require an explicit successful end of stream."""
    payload = dict(payload or {})
    payload["stream"] = True
    payload.setdefault("keep_alive", "2m")
    url = urllib.parse.urlsplit(OLLAMA_URL)
    connection_type = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    connection = connection_type(url.hostname, url.port, timeout=5)
    response = None
    parts, thinking_length, last_obj = [], 0, {}
    complete = False
    if request_id:
        with CANCEL_LOCK:
            ACTIVE_CONNECTIONS[request_id] = (connection, response)
    try:
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("analysis cancelled")
        connection.connect()
        connection.sock.settimeout(timeout)
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("analysis cancelled")
        connection.request("POST", (url.path.rstrip("/") + path),
                           body=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                           headers={"Content-Type": "application/json"})
        response = connection.getresponse()
        if request_id:
            with CANCEL_LOCK:
                ACTIVE_CONNECTIONS[request_id] = (connection, response)
        if response.status >= 400:
            raise ai_error(Exception(response.read(16000).decode("utf-8", errors="replace") or f"HTTP {response.status}"))
        while True:
            if cancel_event is not None and cancel_event.is_set():
                raise InterruptedError("analysis cancelled")
            raw = response.readline(2_000_001)
            if not raw:
                break
            if len(raw) > 2_000_000:
                raise AIRequestError("Ollama 응답 줄이 너무 큽니다.", "invalid_stream")
            if not raw.strip():
                continue
            try:
                obj = json.loads(raw.decode("utf-8"))
            except (ValueError, UnicodeError) as error:
                raise AIRequestError("Ollama 응답 스트림을 해석하지 못했습니다.", "invalid_stream", str(error)) from error
            if not isinstance(obj, dict):
                raise AIRequestError("Ollama 응답 형식이 올바르지 않습니다.", "invalid_stream")
            if obj.get("error"):
                raise ai_error(Exception(error_text(obj["error"])))
            last_obj = obj
            msg = obj.get("message") or {}
            chunk = msg.get("content", "") if path == "/api/chat" else obj.get("response", "")
            if not isinstance(chunk, str):
                raise AIRequestError("Ollama 응답 내용이 문자열이 아닙니다.", "invalid_stream")
            parts.append(chunk)
            thinking_length += len(str(msg.get("thinking") or obj.get("thinking") or ""))
            if obj.get("done") is True:
                complete = True
                break
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("analysis cancelled")
        if not complete:
            raise AIRequestError("AI 응답이 완료되기 전에 연결이 끊어졌습니다.", "ollama_disconnected",
                                 "Ollama 스트림에 done=true 종료 응답이 없습니다.", "Ollama 로그를 확인한 뒤 다시 실행하세요.")
        content = "".join(parts)
        if path == "/api/chat":
            if not content.strip():
                raise AIRequestError("AI가 분석 내용을 반환하지 않았습니다.", "empty_response",
                                     f"done_reason={last_obj.get('done_reason', 'unknown')}; thinking_length={thinking_length}",
                                     "모델 예열 후 다시 시도하세요. 반복되면 Ollama와 모델을 업데이트하세요.")
            last_obj["message"] = {"role": "assistant", "content": content}
        else:
            last_obj["response"] = content
        if thinking_length:
            last_obj["thinking_length"] = thinking_length
        return last_obj
    except Exception:
        if cancel_event is not None and cancel_event.is_set():
            raise InterruptedError("analysis cancelled") from None
        raise
    finally:
        if request_id:
            with CANCEL_LOCK:
                ACTIVE_CONNECTIONS.pop(request_id, None)
        if response is not None:
            response.close()
        connection.close()


def load_model(model, requested_options, cancel_event, request_id):
    preflight = preflight_model(model, requested_options.get("num_ctx", 6144))
    options = {"num_ctx": preflight["max_ctx"],
               "num_thread": min(preflight["threads"], max(1, int(requested_options.get("num_thread", preflight["threads"]))))}
    recovery = []
    for attempt in range(2):
        if cancel_event.is_set():
            raise InterruptedError("analysis cancelled")
        try:
            result = ollama_stream_request("/api/generate", {"model": model, "options": options, "keep_alive": "2m"},
                                           timeout=180, cancel_event=cancel_event, request_id=request_id)
            return {"ok": True, "options": options, "model": preflight["model"], "system": preflight["system"],
                    "recovery": recovery, "load_seconds": round(result.get("load_duration", 0) / 1e9, 2)}
        except InterruptedError:
            raise
        except Exception as error:
            failure = ai_error(error)
            can_reduce = failure.code == "memory_insufficient" and options["num_ctx"] > 4096
            cpu_retry = failure.code == "runner_failed" and options.get("num_gpu") != 0
            if attempt or not (can_reduce or cpu_retry):
                if recovery:
                    failure.details = recovery[0]["details"] + " / 재시도: " + failure.details
                raise failure
            info = get_system_info()
            if info.get("ram_available_gb") is not None and info["ram_available_gb"] < 1.5:
                raise failure
            recovery.append({"code": failure.code, "details": failure.details,
                             "action": "CPU 로딩 1회 재시도" if cpu_retry else "Context를 4096으로 낮춰 1회 재시도"})
            try:
                unload_model(model)
            except Exception:
                pass
            options["num_ctx"] = min(options["num_ctx"], 4096)
            if cpu_retry:
                options["num_gpu"] = 0


class Handler(SimpleHTTPRequestHandler):
    server_version = "LocalSermonCritic/6.4.9-bible-ai-load-guard"

    def translate_path(self, path):
        # API handled separately; all other requests are static files from app dir.
        path = path.split("?", 1)[0].split("#", 1)[0]
        if path == "/":
            path = "/index.html"
        candidate = (APP_DIR / os.path.normpath(path.lstrip("/"))).resolve()
        try:
            candidate.relative_to(APP_DIR.resolve())
        except ValueError:
            return str(APP_DIR / "__blocked_path__")
        return str(candidate)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def origin_is_local(self) -> bool:
        origin = (self.headers.get("Origin") or "").strip().lower()
        if not origin:
            return True
        port = self.server.server_address[1]
        return origin in {
            f"http://127.0.0.1:{port}",
            f"http://localhost:{port}",
        }

    def do_GET(self):
        route = self.path.split("?", 1)[0]
        if route == "/bible-source":
            if not self.origin_is_local():
                return json_response(self, 403, {"error": "cross-origin request blocked"})
            try:
                html = fetch_bible_chapter(self.path.partition("?")[2]).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                return self.wfile.write(html)
            except ValueError as error:
                return json_response(self, 400, {"error": str(error)})
            except Exception as error:
                return json_response(self, 502, {"error": "대한성서공회 본문을 불러오지 못했습니다. 인터넷 연결을 확인하거나 본문을 직접 입력하세요.", "details": str(error)})
        if route == "/api/system":
            return json_response(self, 200, get_system_info())
        if route == "/api/health":
            ok = wait_for_ollama(0.7)
            tags = []
            if ok:
                try:
                    data = ollama_request("/api/tags", None, timeout=5)
                    raw_models = data.get("models", []) if isinstance(data, dict) else []
                    if isinstance(raw_models, dict):
                        raw_models = list(raw_models.values())
                    if not isinstance(raw_models, list):
                        raw_models = []
                    tags = [item for item in (normalize_ollama_model(m) for m in raw_models) if item]
                except Exception:
                    ok = False
            return json_response(self, 200, {"ok": ok, "ollama_url": OLLAMA_URL, "models": tags})
        if route == "/api/tags":
            try:
                return json_response(self, 200, ollama_request("/api/tags", None, timeout=5))
            except Exception as e:
                return json_response(self, 503, {"error": str(e)})
        return super().do_GET()

    def do_POST(self):
        if not self.origin_is_local():
            return json_response(self, 403, {"error": "cross-origin request blocked"})
        route = self.path.split("?", 1)[0]
        if route == "/api/cancel":
            payload = read_json(self)
            request_id = str(payload.get("request_id", "")).strip()
            with CANCEL_LOCK:
                event = CANCEL_EVENTS.get(request_id)
            if event is not None:
                event.set()
                interrupt_connection(request_id)
            return json_response(self, 200, {"ok": event is not None, "request_id": request_id})
        if route == "/api/preflight":
            try:
                payload = read_json(self)
                return json_response(self, 200, preflight_model(model_text(payload.get("model")), payload.get("num_ctx", 6144)))
            except Exception as error:
                return error_response(self, error)
        if route == "/api/unload":
            model = model_text(read_json(self).get("model"))
            if not model:
                return json_response(self, 400, {"error": "model is required"})
            def release():
                with AI_LOCK:
                    try:
                        unload_model(model)
                    except Exception:
                        pass
            if not AI_LOCK.acquire(blocking=False):
                threading.Thread(target=release, daemon=True).start()
                return json_response(self, 200, {"ok": True, "scheduled": True})
            try:
                result = unload_model(model)
                return json_response(self, 200, {"ok": True, "done_reason": result.get("done_reason", "unload")})
            except Exception as error:
                return error_response(self, error)
            finally:
                AI_LOCK.release()
        if route in {"/api/chat", "/api/load", "/api/generate"}:
            if not AI_LOCK.acquire(blocking=False):
                return error_response(self, AIRequestError("다른 AI 요청이 실행 중입니다.", "ollama_busy", guidance="현재 AI 요청이 끝난 뒤 다시 실행하세요.", status=409))
            request_id = ""
            cancel_event = threading.Event()
            try:
                payload = read_json(self)
                request_id = str(payload.pop("_request_id", "")).strip()
                if request_id:
                    with CANCEL_LOCK:
                        CANCEL_EVENTS[request_id] = cancel_event
                if route == "/api/load":
                    result = load_model(model_text(payload.get("model")), payload.get("options") or {}, cancel_event, request_id)
                else:
                    try:
                        result = ollama_stream_request(route, payload, cancel_event=cancel_event, request_id=request_id)
                    except AIRequestError as error:
                        if error.code != "unsupported_option" or "think" not in payload:
                            raise
                        payload.pop("think", None)
                        result = ollama_stream_request(route, payload, cancel_event=cancel_event, request_id=request_id)
                        result["compatibility_retry"] = "thinking 옵션 미지원으로 해당 옵션만 제거하여 1회 재요청"
                return json_response(self, 200, result)
            except InterruptedError:
                return json_response(self, 409, {"error": "사용자가 AI 요청을 중단했습니다.", "cancelled": True})
            except Exception as error:
                return error_response(self, error)
            finally:
                if request_id:
                    with CANCEL_LOCK:
                        CANCEL_EVENTS.pop(request_id, None)
                AI_LOCK.release()
        if route == "/api/pull":
            try:
                payload = read_json(self)
                model = payload.get("model", "").strip()
                if not model:
                    return json_response(self, 400, {"error": "model is required"})
                # Run CLI pull. IMPORTANT: capture bytes and decode manually.
                # On Korean Windows, subprocess.run(..., text=True) uses cp949 by default,
                # but Ollama may print UTF-8 characters such as progress symbols.
                # That mismatch caused UnicodeDecodeError on /api/pull.
                env = os.environ.copy()
                env.setdefault("PYTHONUTF8", "1")
                env.setdefault("PYTHONIOENCODING", "utf-8")
                proc = subprocess.run(
                    ["ollama", "pull", model],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=False,
                    timeout=7200,
                    env=env,
                )
                stdout = proc.stdout.decode("utf-8", errors="replace")
                stderr = proc.stderr.decode("utf-8", errors="replace")
                return json_response(self, 200 if proc.returncode == 0 else 500, {
                    "ok": proc.returncode == 0,
                    "model": model,
                    "stdout": stdout[-8000:],
                    "stderr": stderr[-8000:],
                    "returncode": proc.returncode,
                })
            except Exception as e:
                return json_response(self, 500, {"error": str(e)})
        return json_response(self, 404, {"error": "Not found"})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    port = args.port
    while not is_port_available(port):
        port += 1
        if port > args.port + 20:
            print("No available port found.")
            sys.exit(1)

    try_start_ollama()
    url = f"http://127.0.0.1:{port}/"
    print("="*72)
    print("Reformed Sermon Ollama Local AI Critic V6.4.9")
    print(f"App URL: {url}")
    print(f"Ollama URL: {OLLAMA_URL}")
    print("Press Ctrl+C in this window to stop the server.")
    print("="*72)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    if not args.no_browser:
        time.sleep(0.6)
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping server.")

if __name__ == "__main__":
    main()
