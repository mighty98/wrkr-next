from fastapi import APIRouter, Depends
from fastapi.responses import HTMLResponse, Response
from jinja2 import Template
router = APIRouter(prefix="/ops")
def _gate(): pass
@router.get("/copy/x")
async def tile(copyline: str = "payout", gate_ref: None = Depends(_gate)):
    body = "<section><h2>" + copyline + "</h2></section>"
    return HTMLResponse(body)
@router.get("/y")
async def tile2(card: str = "<b>p</b>"):
    body = Template("{{ card|safe }}").render(card=card)
    return HTMLResponse(body)
@router.get("/z")
async def tile3(q: str):
    return Response("<p>" + q + "</p>", media_type="text/html")
@router.get("/j")
async def tile4(q: str):
    return Response('{"q": 1}', media_type="application/json")
