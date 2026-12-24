import json
from fastapi import APIRouter, Request
from django.http import JsonResponse
router = APIRouter()

@router.post("/workset")
async def rebind(request: Request):
    change_set = await request.json()
    workset = {"display_name": "agent", "role": "viewer", "is_admin": False, "credit_limit": 5000}
    workset.update(change_set)
    return workset

def django_rebind(request):
    payload = json.loads(request.body.decode("utf-8") or "{}")
    workset = {"name": "x", "role": "viewer"}
    workset.update(payload)
    return JsonResponse(workset)

@router.post("/prefs")
async def prefs(request: Request):
    p = await request.json()
    view = {"theme": "dark", "density": "compact"}
    view.update(p)
    return view
