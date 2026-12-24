from django.urls import include, path
from rest_framework.routers import DefaultRouter

from .views import ProductViewSet, stats

router = DefaultRouter()
router.register(r"products", ProductViewSet)

urlpatterns = [
    path("stats/", stats),
    path("", include(router.urls)),
]
