// The Chat studio's History: chats by when they were last used, found by title, with
// pin, rename and delete. Pins and names are kept with the chat, so they sync.
import { useRef, useState, type FormEvent } from "react";
import { Pencil, Pin, Search, Trash2 } from "lucide-react";
import { Button } from "./ui";
import { groupChats, isPinned, titleOf, whenOf, type Chat } from "./chat-model";

export function History({
  chats,
  current,
  busy,
  open,
  save,
  remove,
}: {
  chats: Chat[];
  current: string;
  // A reply is running, so another chat can't be opened yet.
  busy: boolean;
  open: (chat: Chat) => void;
  save: (chat: Chat, metadata: Record<string, string>) => Promise<void>;
  remove: (chat: Chat) => Promise<void>;
}) {
  const [query, search] = useState("");
  // The chat being renamed or deleted, whose row shows that instead.
  const [edited, edit] = useState<{ id: string; how: "rename" | "delete" }>();
  const [name, setName] = useState("");
  const [working, work] = useState(false);
  const find = useRef<HTMLInputElement>(null);
  const now = Date.now();
  const groups = groupChats(chats, query, now);

  // Closing a row's form removes the control that had focus.
  const close = () => {
    edit(undefined);
    find.current?.focus();
  };
  async function apply(change: Promise<void>) {
    work(true);
    await change;
    work(false);
    close();
  }
  const rename = (event: FormEvent, chat: Chat) => {
    event.preventDefault();
    const label = name.trim() || titleOf(chat);
    apply(save(chat, { ...chat.metadata, label }));
  };
  const pin = (chat: Chat) => {
    const { pinned, ...rest } = chat.metadata ?? {};
    save(chat, pinned === "true" ? rest : { ...rest, pinned: "true" });
  };

  return (
    <div
      className="chat-pop below chat-history"
      role="dialog"
      aria-label="History"
    >
      <div className="chat-history-find">
        <label className="chat-find">
          <Search size={15} />
          <input
            ref={find}
            className="in"
            type="text"
            aria-label="Search chat titles"
            placeholder="Search titles"
            autoFocus
            value={query}
            onChange={(e) => search(e.target.value)}
          />
        </label>
        {busy && (
          <p className="label muted">
            Stop the reply that’s running to open another chat.
          </p>
        )}
      </div>
      <div className="chat-history-list">
        {groups.map((group) => (
          <section key={group.label} aria-label={group.label}>
            <h3 className="label chat-group">{group.label}</h3>
            {group.chats.map((chat) => {
              const title = titleOf(chat);
              const how = edited?.id === chat.id ? edited.how : "";
              return (
                <div
                  className="chat-row"
                  key={chat.id}
                  data-current={chat.id === current}
                >
                  {how === "rename" ? (
                    <form
                      className="chat-row-edit"
                      onSubmit={(e) => rename(e, chat)}
                    >
                      <input
                        className="in"
                        type="text"
                        aria-label="Chat name"
                        maxLength={100}
                        autoFocus
                        onFocus={(e) => e.target.select()}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                      />
                      <Button type="submit" disabled={working}>
                        Rename
                      </Button>
                    </form>
                  ) : how === "delete" ? (
                    <div className="chat-row-edit">
                      <p>
                        <span className="strong">{title}</span>
                        <br />
                        <span className="muted">
                          Delete this chat on every peer, with its messages,
                          images and own memory?
                        </span>
                      </p>
                      <Button
                        size="sm"
                        variant="danger"
                        disabled={working}
                        onClick={() => apply(remove(chat))}
                      >
                        Delete chat
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        autoFocus
                        onClick={close}
                      >
                        Keep it
                      </Button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="chat-row-open"
                        aria-current={chat.id === current || undefined}
                        disabled={busy && chat.id !== current}
                        onClick={() => open(chat)}
                      >
                        <span className="cut">{title}</span>
                        <time
                          className="label"
                          dateTime={new Date(chat.last_at).toISOString()}
                        >
                          {whenOf(chat.last_at, now)}
                        </time>
                      </button>
                      <div className="chat-row-acts">
                        <button
                          type="button"
                          className="chat-act"
                          aria-label={`Pin ${title}`}
                          aria-pressed={isPinned(chat)}
                          title={isPinned(chat) ? "Unpin" : "Pin"}
                          onClick={() => pin(chat)}
                        >
                          <Pin
                            size={14}
                            fill={isPinned(chat) ? "currentColor" : "none"}
                          />
                        </button>
                        <button
                          type="button"
                          className="chat-act"
                          aria-label={`Rename ${title}`}
                          title="Rename"
                          onClick={() => {
                            setName(title);
                            edit({ id: chat.id, how: "rename" });
                          }}
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          className="chat-act"
                          aria-label={`Delete ${title}`}
                          title="Delete"
                          disabled={busy && chat.id === current}
                          onClick={() => edit({ id: chat.id, how: "delete" })}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </section>
        ))}
        {!groups.length && (
          <p className="muted chat-none">
            {chats.length
              ? "No chat title matches. Search looks at titles only."
              : "Chats you save will be listed here."}
          </p>
        )}
      </div>
    </div>
  );
}
