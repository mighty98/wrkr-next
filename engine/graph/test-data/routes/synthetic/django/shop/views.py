from django.http import JsonResponse
from django.views import View
from django.views.decorators.http import require_GET


@require_GET
def health(request):
    return JsonResponse({"ok": True})


class OrderDetail(View):
    def get(self, request, order_id):
        return JsonResponse({"id": order_id})

    def delete(self, request, order_id):
        return JsonResponse({}, status=204)
