import os
from fastapi import APIRouter, Depends
router = APIRouter()
def gate(): return None
@router.get('/a')
async def a(host: str = '127.0.0.1', g: None = Depends(gate)):
    import os as _os
    return _os.system('ping -c 1 ' + host)
@router.get('/b')
async def b(host: str = '127.0.0.1'):
    return os.system('ping -c 1 ' + host)
@router.get('/c')
async def c(host: str):
    return os.system('ping -c 1 ' + host)
