"""Issue #16: the desktop window keeps the native right-click menu (pywebview shows it only in debug mode)."""

from __future__ import annotations

from types import SimpleNamespace

from fbadmin.desktop import _webview_start_options


def test_context_menu_on_by_default(monkeypatch):
    monkeypatch.delenv("FBADMIN_DESKTOP_CONTEXT_MENU", raising=False)
    monkeypatch.delenv("PYWEBVIEW_LOG", raising=False)
    wv = SimpleNamespace(settings={"OPEN_DEVTOOLS_IN_DEBUG": True})
    assert _webview_start_options(wv) == {"debug": True}
    assert wv.settings["OPEN_DEVTOOLS_IN_DEBUG"] is False  # no developer tools window
    import os

    assert os.environ["PYWEBVIEW_LOG"] == "warning"


def test_context_menu_off(monkeypatch):
    monkeypatch.setenv("FBADMIN_DESKTOP_CONTEXT_MENU", "0")
    assert _webview_start_options(SimpleNamespace(settings={})) == {}


def test_old_pywebview_without_settings(monkeypatch):
    monkeypatch.delenv("FBADMIN_DESKTOP_CONTEXT_MENU", raising=False)

    class Frozen(dict):
        def __setitem__(self, k, v):
            raise KeyError(k)

    assert _webview_start_options(SimpleNamespace(settings=Frozen())) == {}
