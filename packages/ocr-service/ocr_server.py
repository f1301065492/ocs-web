"""
独立 OCR 服务（ddddocr HTTP 封装）。

从 OCS 主镜像拆出来：OCS 容器不再内置 ddddocr，通过 OCS_OCR_API_URL
调这个服务。这样重建 OCS 镜像时不用再装 python/ddddocr（省 ~300MB、省构建时间），
OCR 容器可以长期不动。

接口（与 packages/server/src/util/ocr.ts 的 HTTP 分支对应）：
  GET  /healthz                      -> {"ok": true, "canOCR": true}
  POST /ocr   {"image": "<base64>"}  -> {"code": "<识别文本>"} 或 {"error": "..."}
  POST /det   {"target": "<base64>", "bg": "<base64>"}
                                     -> {"target_y": int, "target": [x1,y1,x2,y2]} 或 {"error": "..."}

只用标准库 + ddddocr，不引入 Flask 等框架，镜像更小、依赖更少。
"""
import base64
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# 强制 CPU 推理：无 NVIDIA 显卡的机器上 onnxruntime 初始化会报错
os.environ['CUDA_VISIBLE_DEVICES'] = ''

_ocr = None
_det = None


def get_ocr():
    global _ocr
    if _ocr is None:
        import ddddocr
        _ocr = ddddocr.DdddOcr(show_ad=False)
    return _ocr


def get_det():
    global _det
    if _det is None:
        import ddddocr
        _det = ddddocr.DdddOcr(det=False, ocr=False, show_ad=False)
    return _det


def decode(data):
    """兼容纯 base64 与 data:image/...;base64, 前缀两种写法。"""
    if not isinstance(data, str) or not data:
        raise ValueError('缺少图片数据')
    if ',' in data and data.strip().startswith('data:'):
        data = data.split(',', 1)[1]
    return base64.b64decode(data)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        # 保留访问日志，便于排查 OCS 是否真的调到了 OCR 服务
        super().log_message(fmt, *args)

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode('utf-8'))
        except Exception:
            return {}

    def do_GET(self):
        if self.path.split('?', 1)[0] == '/healthz':
            self._json({'ok': True, 'canOCR': True})
        else:
            self._json({'error': 'not found'}, 404)

    def do_POST(self):
        route = self.path.split('?', 1)[0]
        if route not in ('/ocr', '/det'):
            self._json({'error': 'not found'}, 404)
            return
        payload = self._body()
        try:
            if route == '/ocr':
                raw = decode(payload.get('image'))
                code = get_ocr().classification(raw)
                self._json({'code': str(code)})
            else:
                target = decode(payload.get('target'))
                bg = decode(payload.get('bg'))
                result = get_det().slide_match(target, bg)
                # ddddocr 返回 dict：{'target_y': int, 'target': [x1,y1,x2,y2]}
                self._json({
                    'target_y': result.get('target_y'),
                    'target': result.get('target')
                })
        except Exception as e:
            # 识别失败返回 200 + error 字段，与 OCS 的 /ocr 端点行为一致
            self._json({'error': str(e)})


def main():
    port = int(os.environ.get('OCR_PORT', '8000'))
    host = os.environ.get('OCR_HOST', '0.0.0.0')
    # 启动时预热模型，避免首次识别超时（worker 脚本默认超时 60s）
    try:
        get_ocr()
        get_det()
        print('[ocr-service] ddddocr models loaded', flush=True)
    except Exception as e:
        print(f'[ocr-service] model preload failed: {e}', flush=True)
    server = ThreadingHTTPServer((host, port), Handler)
    print(f'[ocr-service] listening on {host}:{port}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
