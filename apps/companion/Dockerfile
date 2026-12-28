FROM python:3.12-slim
WORKDIR /app
COPY apps/companion/requirements.txt .
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt
COPY packages/telemetry/battery.py apps/companion/monitor.py ./
COPY packages/telemetry/flight.py ./
COPY packages/telemetry/host_metrics.py ./
COPY packages/media/whip.py apps/companion/preview.py ./
COPY apps/companion/observer.py apps/companion/recorder.py ./
RUN mkdir /loiter && chown 1000:1000 /loiter && apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
USER 1000:1000
CMD ["python", "-u", "monitor.py"]
