# Notifications and @mentions

In [server mode](SECURITY.md#running-in-server-mode), where several people share fbadmin, each user has an inbox of personal
notifications. The bell in the top bar shows how many are unread; click it to open the inbox.

![The inbox of a developer: a rejected change request and a mention](screenshots/inbox.png)

You are notified when:

* **someone mentions you** with `@name` in a [comment](COMMENTS.md) on an object or a notebook, or in a
  [change request](CHANGE_REQUESTS.md): its description, a comment on it, or an approval or rejection note;
* **your change request** is approved, rejected, applied or fails to apply, or someone comments on it;
* **an evidence collection you started is over**: the week of continuous trace for the
  [unused index finder](MONITORING.md#collecting-better-evidence).

You are never notified about what you did yourself. When the author of a change request is also mentioned
in a rejection, they get one notification, not two.

## Mentioning someone

Type `@` and the start of a user name in a comment or a change request: fbadmin suggests matching users.
Use the arrow keys and **Enter** or **Tab** to pick one, or **Esc** to close the list. User names that are
e-mail addresses work too (`@ann@example.org`). An address written without `@` in front, like
`bob@example.org`, is not a mention.

**Mentions respect permissions.** A user is told only about what they may see: someone without the *read*
level on the object or database, or who can't see the notebook, is not notified. Nothing tells the author
who was not notified, so a mention reveals nothing about what other people may see. Editing a comment
notifies only the users the edit newly mentions.

## The inbox

Click a notification to go to what it is about: the object (its **Comments** tab), the notebook, the
change request, or the unused indices of the database. Opening it marks it read. **Mark all read**, **Unread only** and **Delete** keep the list
short. fbadmin keeps up to 200 notifications per user and drops the oldest read ones first.

## By e-mail

Notifications can also arrive by e-mail:

1. An fbadmin administrator chooses an e-mail [alert channel](ALERTS.md#channels) under **E-mail
   notifications through** in the inbox. Its SMTP server sends the messages; each message goes to the
   e-mail address of the user's fbadmin account, not to the channel's own recipients.
2. Each user who wants them ticks **Also e-mail them to …** in their inbox. This needs an e-mail address
   on their account.

The inbox keeps every notification whether the e-mail could be sent or not.

## Desktop mode

In desktop mode there is one user and nobody to notify: there is no bell, and `@name` is plain text. The
[`comment.added`](ALERTS.md#events) and `change.request` alert events still tell a team channel about new
comments and change requests.

Notifications are kept in `<data dir>/inbox.json`.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/inbox?unread=&limit=` | your notifications, newest first, and the unread count |
| POST | `/api/inbox/read` `{ids}` | mark these read (`ids` null: all) |
| DELETE | `/api/inbox/{id}` | delete one |
| GET / PUT | `/api/inbox/prefs` `{email}` | whether you also get them by e-mail |
| GET | `/api/inbox/users?q=` | user names for @mention completion |
| GET / PUT | `/api/inbox/settings` `{email_channel}` | administrators: the e-mail channel that sends them |
