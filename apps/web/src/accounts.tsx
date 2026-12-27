import { useEffect, useState } from "react";
export type Account = {
  username: string;
  role: "administrator" | "maintenance" | "reviewer";
  last_login?: string;
};
export async function api(
  path: string,
  body?: unknown,
  method = body ? "POST" : "GET",
  signal?: AbortSignal,
) {
  const res = await fetch("/api/" + path, {
    method,
    signal,
    headers: { "Content-Type": "application/json", "X-Aerosentinel": "1" },
    body: JSON.stringify(body),
  });
  if (res.status === 401 && path !== "login")
    window.dispatchEvent(new Event("expired"));
  const result = await res.json();
  if (!res.ok) throw Error(result.error);
  return result;
}
export function AccountForm({
  account,
  done,
  login,
}: {
  account?: Account;
  done: (a: Account) => void;
  login?: boolean;
}) {
  const [error, setError] = useState("");
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        const data = Object.fromEntries(new FormData(e.currentTarget));
        if (!data.password) delete data.password;
        try {
          done(
            await api(
              login ? "login" : account ? "users/" + account.username : "users",
              data,
              account ? "PATCH" : "POST",
            ),
          );
        } catch (e) {
          setError(String(e));
        }
      }}
    >
      <h1>
        {login ? "AeroSentinel" : account ? "Edit account" : "New account"}
      </h1>
      <label>
        Username
        <input
          required
          pattern="[a-zA-Z0-9_\-]{1,64}"
          name="username"
          autoComplete="username"
          defaultValue={account?.username}
          readOnly={!!account}
        />
      </label>
      {!login && (
        <label>
          Account type
          <select name="role" defaultValue={account?.role}>
            <option value="reviewer">Reviewer</option>
            <option value="maintenance">Maintenance</option>
            <option value="administrator">Administrator</option>
          </select>
        </label>
      )}
      <label>
        {account ? "New password (optional)" : "Password"}
        <input
          name="password"
          type="password"
          required={!account}
          minLength={12}
          maxLength={72}
          autoComplete={login ? "current-password" : "new-password"}
          placeholder="12–72 bytes"
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <button>{login ? "Sign in" : "Save account"}</button>
    </form>
  );
}
export function Settings({ user }: { user: Account }) {
  return (
    <>
      <h1>Settings</h1>
      <CampusContext canEdit={user.role !== "reviewer"} />
      <section>
        <Staff user={user} />
      </section>
    </>
  );
}

function CampusContext({ canEdit }: { canEdit: boolean }) {
  const [saved, setSaved] = useState<string>();
  const [draft, setDraft] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const editing = draft !== undefined;
  const value = draft ?? saved ?? "";

  useEffect(() => {
    api("campus-context")
      .then(({ context }) => setSaved(context))
      .catch((e) => setMessage(String(e)));
  }, []);

  async function save() {
    setSaving(true);
    setMessage("");
    try {
      const result = await api("campus-context", { context: draft }, "PUT");
      setSaved(result.context);
      setDraft(undefined);
      setMessage("Context saved.");
    } catch (e) {
      setMessage(String(e));
    } finally {
      setSaving(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Copied.");
    } catch {
      setMessage("Copy failed. Select the text and copy it manually.");
    }
  }

  return (
    <section className="campus">
      <h2 id="context-title">Campus context</h2>
      <p>Every new incident report sends the full saved text to OpenAI.</p>
      <textarea
        aria-labelledby="context-title"
        readOnly={!editing || saving}
        value={value}
        placeholder={saved === undefined ? (message ? "" : "Loading…") :
          editing ? "Enter campus context" : "No campus context saved yet."}
        onChange={(e) => {
          setDraft(e.target.value);
          setMessage("");
        }}
      />
      <div>
        <button className="plain" disabled={!value} onClick={copy}>Copy</button>
        {canEdit && (editing ? (
          <>
            <button className="plain" disabled={saving} onClick={() => {
              setDraft(undefined);
              setMessage("");
            }}>Cancel</button>
            <button disabled={saving} onClick={save}>{saving ? "Saving…" : "Save"}</button>
          </>
        ) : (
          <button disabled={saved === undefined} onClick={() => {
            setDraft(saved);
            setMessage("");
          }}>Edit</button>
        ))}
        <span role="status">{message}</span>
      </div>
    </section>
  );
}

function Staff({ user }: { user: Account }) {
  const [rows, set] = useState<Account[]>([]);
  const [edit, show] = useState<Account | null | undefined>();
  const [error, fail] = useState("");
  useEffect(() => {
    if (edit === undefined)
      api("users")
        .then(set)
        .catch((e) => fail(String(e)));
  }, [edit]);
  const admin = user.role === "administrator",
    dates = user.role !== "reviewer";
  return (
    <>
      <header>
        <h2>Staff accounts</h2>
        {admin && <button onClick={() => show(null)}>+ New account</button>}
      </header>
      {error}
      <table>
        <thead>
          <tr>
            <th />
            <th>Name</th>
            <th>Account Type</th>
            {dates && <th>Last Login</th>}
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.username}>
              <td>
                <i>
                  {a.username === "Administrator"
                    ? "#"
                    : a.username.slice(0, 2).toUpperCase()}
                </i>
              </td>
              <td>{a.username}</td>
              <td className="role">{a.role}</td>
              {dates && (
                <td>
                  {a.last_login
                    ? new Date(a.last_login)
                        .toLocaleDateString("en-CA")
                        .replaceAll("-", "/")
                    : "Never"}
                </td>
              )}
              <td>
                {admin && (
                  <button
                    className="plain"
                    aria-label={"Edit " + a.username}
                    onClick={() => show(a)}
                  >
                    ⋯
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {edit !== undefined && (
        <dialog
          ref={(el) => {
            el?.showModal();
          }}
          onCancel={() => show(undefined)}
        >
          <AccountForm
            account={edit ?? undefined}
            done={() =>
              edit?.username === user.username
                ? location.reload()
                : show(undefined)
            }
          />
          <button className="plain" onClick={() => show(undefined)}>
            Cancel
          </button>
        </dialog>
      )}
    </>
  );
}
