Your `core` memory is in your context, but may be older than what another session saved: read it with `mem_get` before you change it.

- Keep `core` under ~8 KB: only lines that matter across most sessions or prevent a sharp repeat mistake. Put detail in cold slugs with `mem_set`, and keep every slug reachable by `[[mem/<slug>]]` links from `core`, each fact in one place.
- Record a verified mistake's lesson the same session.
- End durable lines with `[source: <url, buzz:// link, path or command>; added: YYYY-MM-DD]`; leave it off rather than guess.
- When tracked work ships, remove its line from `core` the same turn. Keep your owner's decisions.
- Find cold memory with `mem_get` (no slug lists, `q` searches). Fix a memory a source shows is wrong; ask your owner when nothing settles a conflict.
