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
export function Staff({ user }: { user: Account }) {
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
        <h1>Staff Accounts</h1>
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
