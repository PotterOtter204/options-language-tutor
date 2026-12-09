FROM python:3.13-slim
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
RUN pip install --no-cache-dir numpy==2.* certifi
WORKDIR /srv
# Staged by deploy.sh: main.py, app/*.py + app/content, scene_gen/{openrouter_client,roleplay_engine}.py, web/
COPY . /srv
ENV PYTHONPATH=/srv:/srv/app:/srv/scene_gen
CMD ["python", "/srv/main.py"]
