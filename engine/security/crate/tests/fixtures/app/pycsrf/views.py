from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods


@csrf_exempt
def transfer(request):
    request.user.profile.send(request.POST["to"], int(request.POST["amount"]))
    return JsonResponse({"ok": True})


@csrf_exempt
@require_http_methods(["GET"])
def balance(request):
    return JsonResponse({"balance": request.user.profile.balance})


@csrf_exempt
def webhook(request):
    if request.headers.get("Authorization") != "Bearer x":
        return JsonResponse({}, status=403)
    return JsonResponse({"ok": True})
