"""Browser notifications for alerts' new listings (chat/push.py). Run every minute from cron:

    * * * * * cd ~/FindleWeb && venv/bin/python manage.py send_alert_pushes >> ~/logs/alert_push.log 2>&1
"""

import fcntl
import os
import tempfile

from django.core.management.base import BaseCommand
from django.utils import timezone

from chat import push


class Command(BaseCommand):
    help = "Send browser notifications for the alerts' new matches (cron: every minute)."

    def handle(self, *args, **options):
        # A run still going (a slow API) is left alone: two at once would push the same listings twice
        with open(os.path.join(tempfile.gettempdir(), 'findle_alert_push.lock'), 'w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
            sent = push.send_pending()
        if sent:
            self.stdout.write(f"{timezone.now():%Y-%m-%d %H:%M:%S} sent {sent}")
