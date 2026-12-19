# syntax=docker/dockerfile:1

# 独立 OCR 服务镜像：只装 ddddocr，不含 OCS/Chrome。
# OCS 容器通过 OCS_OCR_API_URL=http://ocs-ocr:8000 调用它。
# 重建 OCS 镜像时此镜像不用动。
FROM python:3.11-slim

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    CUDA_VISIBLE_DEVICES=''

WORKDIR /app

# 国内构建加速：pip 走清华源
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple \
    "ddddocr==1.5.6"

COPY ocr_server.py /app/ocr_server.py

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/healthz', timeout=3)" || exit 1

CMD ["python", "/app/ocr_server.py"]
