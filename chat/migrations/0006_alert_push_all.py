from django.db import migrations, models


def every_alert_unless_chosen(apps, schema_editor):
    """A choice still at the old start ("manual" with nothing switched on) becomes "all", the new start. Nothing was
    ever pushed for it: with no alert on there was nothing to send."""
    AlertPush = apps.get_model('chat', 'AlertPush')
    for choice in AlertPush.objects.filter(mode='manual'):
        if not choice.enabled_alerts:
            choice.mode = 'all'
            choice.save(update_fields=['mode'])


class Migration(migrations.Migration):

    dependencies = [
        ('chat', '0005_alert_push'),
    ]

    operations = [
        migrations.AlterField(
            model_name='alertpush',
            name='mode',
            field=models.CharField(choices=[('all', 'All alerts'), ('none', 'None'), ('manual', 'Chosen alerts')], default='all', max_length=8),
        ),
        migrations.RunPython(every_alert_unless_chosen, migrations.RunPython.noop),
    ]
