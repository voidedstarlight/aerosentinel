FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && mkdir /data && chown 1000:1000 /data
COPY sensor.py .
USER 1000:1000
ENV DB_PATH=/data/events.sqlite3 PYTHONDONTWRITEBYTECODE=1
CMD ["python", "-m", "uvicorn", "sensor:app", "--host", "0.0.0.0", "--port", "8000"]
