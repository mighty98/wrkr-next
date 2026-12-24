import logging
from django.http import JsonResponse
logger = logging.getLogger(__name__)
def tally(request):
    body = request.body.decode('utf-8')
    logger.warning('tally body=%s bearer=%s', body, request.headers.get('authorization'))
    name = request.GET.get('name')
    logger.info('hello %s', name)
    logger.info('hello %r', repr(name))
    logger.info('user logged in')
    return JsonResponse({})
