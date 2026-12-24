import json, os
from pymongo import MongoClient
from django.http import JsonResponse

def mongo_lane(request):
    payload = json.loads(request.body.decode("utf-8") or "{}")
    query = payload.get("filter", payload)
    doc = MongoClient(os.environ.get("MONGO_URL")).ops.records.find_one(query)
    return JsonResponse({"match": repr(doc)})

def by_name(request):
    name = request.GET.get("name", "")
    doc = MongoClient().ops.records.find_one({"name": name})
    return JsonResponse({"match": repr(doc)})
