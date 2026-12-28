import { useEffect, useState } from "react";
import { call, day, plural, type App, type Data, type User } from "./data";
import { Button, Confirm, Field, Section } from "./ui";

export function Memory({ run, tick, status }: App) {
  const [user, set] = useState("desktop");
  // An application key's ID, or a user's. With users, this desktop's comes first.
  const people: User[] = status.users ?? [];
  const [app, choose] = useState<string>(status.user ?? "");
  const person = people.some((p) => p.id === app);
  const [apps, keys] = useState<Data[]>([]);
  const [snapshot, show] = useState<Data>();
  const [failed, fail] = useState(false);
  const identity = JSON.stringify([app, user]);
  const data = snapshot?.identity === identity ? snapshot : undefined;
  const chats: Data[] = data?.chats ?? [];
  const revision = JSON.stringify(status.versions);
  const backlog = status.extraction_backlog;
  const pending = data?.extraction?.pending ?? 0;
  const retrying = data?.extraction?.retrying ?? 0;
  const [open, pick] = useState<string>();
  const [draft, edit] = useState("");
  const [scope, limit] = useState("");
  const [asking, ask] = useState(false);
  const owner = person ? { account: app } : { user, ...(app ? { app } : {}) };

  useEffect(() => {
    call("applications")
      .then(keys)
      .catch(() => {});
  }, [tick]);
  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    fail(false);
    if (!user.trim()) return show(undefined);
    async function refresh() {
      try {
        const [m, h] = await Promise.all([
          call("memory", owner),
          call("history", owner),
        ]);
        if (!current) return;
        show({ ...m, chats: h, identity });
        fail(false);
        if (m.extraction?.pending && status.options?.extract)
          timer = setTimeout(refresh, 2500);
      } catch {
        if (!current) return;
        fail(true);
        show(undefined);
        timer = setTimeout(refresh, 5000);
      }
    }
    refresh();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [identity, tick, revision, backlog, status.options?.extract]);
  const close = () => {
    pick(undefined);
    edit("");
    limit("");
    ask(false);
  };
  useEffect(close, [user, app]);

  const label = (id: string) => {
    const chat = chats.find((c) => c.id === id);
    return chat ? chat.metadata?.label || chat.id : "Deleted chat";
  };
  const memories: Data[] = data?.memories ?? [];
  const selected = memories.find((m) => m.id === open);
  const note = (m: Data) => {
    const chat = m.source_conversation || m.conversation;
    return [
      m.source === "manual" ? "Added by hand" : "Learned",
      chat && label(chat),
      day(m.created_at),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const save = async () => {
    if (
      await run("edit", {
        ...owner,
        content: draft.trim(),
        id: selected?.id ?? "",
        conversation: selected ? selected.conversation : scope,
      })
    )
      close();
  };
  const still = !draft.trim() || draft.trim() === selected?.content;
  const groups = [
    {
      title: "Global memories",
      items: memories.filter((m) => !m.conversation),
    },
    {
      title: "Used in one chat",
      items: memories.filter((m) => m.conversation),
    },
  ].filter((g) => g.items.length);
  const buttons = (
    <>
      <Button variant="ghost" onClick={close}>
        Cancel
      </Button>
      <Button disabled={still} onClick={save}>
        Save
      </Button>
    </>
  );

  return (
    <div className="page">
      <div className="row">
        <div className="stack tight grow">
          <h1 className="title">Memory</h1>
          <p className="prose muted">
            What models remember between saved chats.
            {memories.length > 0 && " Choose one to edit it."}
          </p>
        </div>
        <Button
          variant="primary"
          disabled={!data}
          onClick={() => {
            close();
            pick("new");
          }}
        >
          Add memory
        </Button>
      </div>
      <div className="stack gap">
        <div className="two" style={{ maxWidth: 536, gap: 16 }}>
          <Field label={people.length ? "Whose memory" : "Application"}>
            <select
              className="in"
              value={app}
              onChange={(e) => choose(e.target.value)}
            >
              {people.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
              {!status.user && <option value="">Desktop</option>}
              {apps
                // A user's keys show what the user has.
                .filter((a) => a.state && a.name !== "Desktop" && !a.user)
                .map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.name}
                    {people.length > 0 && ", a key without a user"}
                  </option>
                ))}
            </select>
          </Field>
          {!person && (
            <Field label={people.length ? "X-MindCluster-User" : "User"}>
              <input
                className="in code"
                value={user}
                onChange={(e) => set(e.target.value)}
              />
            </Field>
          )}
        </div>

        {failed && (
          <p role="alert" className="bad">
            Couldn’t refresh memory. Retrying…
          </p>
        )}
        {data && (
          <div role="status" className="muted">
            {!status.options?.extract
              ? "Automatic extraction is paused on this peer."
              : pending
                ? `Extracting memory on this peer · ${pending} pending${retrying ? " · " + retrying + " retrying" : ""}`
                : "Automatic extraction is on. No pending work on this peer."}
          </div>
        )}
        {open === "new" && data && (
          <div className="edit">
            <Field label="What to remember">
              <textarea
                className="in prose"
                rows={2}
                maxLength={4096}
                autoFocus
                placeholder="One fact or preference"
                value={draft}
                onChange={(e) => edit(e.target.value)}
              />
            </Field>
            <div className="row" style={{ alignItems: "flex-end" }}>
              <div style={{ flex: "0 1 240px", marginRight: "auto" }}>
                <Field label="Use it in">
                  <select
                    className="in"
                    value={scope}
                    onChange={(e) => limit(e.target.value)}
                  >
                    <option value="">Every saved chat</option>
                    {chats.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.metadata?.label || c.id}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {buttons}
            </div>
          </div>
        )}

        {data && !pending && !memories.length && open !== "new" && (
          <p className="prose muted">
            No memories for this user yet. You can add one by hand.
          </p>
        )}

        {groups.map((g) => (
          <Section key={g.title} title={g.title}>
            {g.items.map((m) =>
              m.id === open ? (
                <div className="edit" key={m.id}>
                  <textarea
                    className="in prose"
                    rows={2}
                    maxLength={4096}
                    aria-label="Memory"
                    autoFocus
                    value={draft}
                    onChange={(e) => edit(e.target.value)}
                  />
                  <div className="muted wrap">
                    {note(m)}
                    {m.source !== "manual" && (
                      <span className="code wrap" style={{ display: "block" }}>
                        Source response · {m.source}
                      </span>
                    )}
                  </div>
                  <div className="row">
                    <Button variant="ghost" onClick={() => ask(true)}>
                      Forget
                    </Button>
                    <span className="push" />
                    {buttons}
                  </div>
                </div>
              ) : (
                <button
                  className="mem"
                  key={m.id}
                  onClick={() => {
                    pick(m.id);
                    edit(m.content);
                  }}
                >
                  <span className="prose wrap">{m.content}</span>
                  <span className="muted">{note(m)}</span>
                </button>
              ),
            )}
          </Section>
        ))}

        {data?.summaries?.length > 0 && (
          <Section
            title="Chat summaries"
            note="In a long chat, the model reads a summary in place of the oldest messages. The full chat is kept."
          >
            {data!.summaries.map((s: Data) => (
              <div
                className="stack tight"
                style={{ padding: "8px 12px" }}
                key={s.id}
              >
                <div className="strong">{label(s.id)}</div>
                <div className="prose wrap">{s.content}</div>
                <div className="muted">
                  Covers the first {plural(s.count, "item")}
                </div>
              </div>
            ))}
          </Section>
        )}
      </div>
      {asking && selected && (
        <Confirm
          title="Forget this memory?"
          keep="Keep it"
          action="Forget"
          onClose={() => ask(false)}
          onConfirm={async () => {
            if (await run("forget", { ...owner, id: selected.id })) close();
            else ask(false);
          }}
        >
          Models on every peer stop using it, and nothing said before now can
          bring it back. If you say it again in a later chat, it can be learned
          again. Copies can remain in backups and replication logs.
        </Confirm>
      )}
    </div>
  );
}
