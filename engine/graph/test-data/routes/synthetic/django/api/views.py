from rest_framework import viewsets
from rest_framework.decorators import action, api_view
from rest_framework.response import Response


class ProductViewSet(viewsets.ModelViewSet):
    queryset = []

    @action(detail=True, methods=["post"])
    def restock(self, request, pk=None):
        return Response({"restocked": pk})


@api_view(["GET"])
def stats(request):
    return Response({"count": 0})
