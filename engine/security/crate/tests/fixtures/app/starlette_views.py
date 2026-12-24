import os
from fastapi import APIRouter, Request
from fastapi.responses import RedirectResponse
router = APIRouter()
@router.get('/r')
async def r(lane: str = '/'):
    return RedirectResponse(lane)
@router.post('/m')
async def m(request: Request):
    from pymongo import MongoClient
    payload = await request.json()
    query = payload.get('filter', payload)
    return MongoClient('x').ops.records.find_one(query)
@router.post('/x')
async def x(request: Request):
    from lxml import etree
    parser = etree.XMLParser(load_dtd=True, resolve_entities=True)
    return etree.fromstring(await request.body(), parser).tag
