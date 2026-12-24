from django.urls import include, path

from . import views

urlpatterns = [
    path("health/", views.health),
    path("orders/<int:order_id>/", views.OrderDetail.as_view()),
    path("api/", include("api.urls")),
]
