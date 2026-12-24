FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir fastapi==0.115.12 uvicorn==0.34.0
COPY shop shop
EXPOSE 8080
CMD ["python", "-m", "shop"]
