FROM python:3.12-slim
WORKDIR /app
COPY apps/companion/requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY packages/telemetry/battery.py apps/companion/monitor.py ./
COPY packages/telemetry/host_metrics.py ./
USER 1000:1000
CMD ["python", "-u", "monitor.py"]
