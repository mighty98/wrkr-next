import hashlib
from fastapi import APIRouter, Request

router = APIRouter()


@router.post("/digest")
async def digest(request: Request):
    payload = await request.json()
    phrase = payload.get("phrase", "welcome")
    return {"digest": hashlib.md5(phrase.encode("utf-8")).hexdigest()}


def cache_key(path: str) -> str:
    return hashlib.md5(path.encode("utf-8")).hexdigest()
