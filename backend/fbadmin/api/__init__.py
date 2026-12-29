"""API routers. Feature modules add themselves to ROUTERS (one line each, to merge cleanly)."""

from fastapi import APIRouter

from . import ai  # noqa: I001 - one import per line keeps parallel branches mergeable
from . import databases
from . import jobs
from . import maintenance
from . import query
from . import schedules
from . import servers
from . import trace
from . import metrics
from . import monitoring
from . import replication
from . import version as version_api
from . import object_dialogs
from . import schema
from . import admin
from . import auth
from . import fbsecurity
from . import storage
from . import alerts
from . import datacompare
from . import embedded
from . import upgrade
from . import events
from . import debug
from . import schema_history
from . import library
from . import overview
from . import querybuilder
from . import access
from . import driver as driver_api
from . import kubernetes
from . import replication_setup
from . import backup_keys
from . import migrations
from . import audit_forwarding
from . import regressions
from . import checkup
from . import notebooks
from . import timeline
from . import anonymise
from . import links
from . import forecast
from . import changes
from . import trace_capture
from . import comments
from . import fleet
from . import windows
from . import client
from . import mcp
from . import import_connections
from . import schema_lint
from . import pitr
from . import db_tags
from . import tx_safety
from . import saved_passwords
from . import inbox
from . import incident
from . import regression_explain
from . import unused_followup
from . import readiness
from . import result_export
from . import resumable_uploads
from . import alert_push

ROUTERS: list[APIRouter] = [
    servers.router,
    databases.router,
    query.router,
    jobs.router,
    ai.router,
    maintenance.router,
    trace.router,
    schedules.router,
    monitoring.router,
    monitoring.settings_router,
    metrics.router,
    replication.router,
    replication.conf_router,
    version_api.router,
    object_dialogs.router,
    schema.router,
    auth.router,
    admin.router,
    fbsecurity.router,
    storage.router,
    alerts.router,
    datacompare.router,
    embedded.router,
    upgrade.router,
    events.router,
    debug.router,
    schema_history.router,
    library.router,
    overview.router,
    querybuilder.router,
    access.router,
    driver_api.router,
    kubernetes.router,
    replication_setup.router,
    backup_keys.router,
    migrations.router,
    audit_forwarding.router,
    regressions.router,
    checkup.router,
    notebooks.router,
    timeline.router,
    anonymise.router,
    links.router,
    forecast.router,
    changes.router,
    trace_capture.router,
    comments.router,
    fleet.router,
    windows.router,
    client.router,
    mcp.router,
    import_connections.router,
    schema_lint.router,
    pitr.router,
    db_tags.router,
    tx_safety.router,
    saved_passwords.router,
    inbox.router,
    incident.router,
    regression_explain.router,
    unused_followup.router,
    readiness.router,
    result_export.router,
    resumable_uploads.router,
    alert_push.router,
]
