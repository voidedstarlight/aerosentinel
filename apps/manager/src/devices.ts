import { randomBytes, randomUUID, createHash } from "node:crypto";
import type { MqttClient } from "mqtt";
import { db, clearMetrics } from "./store";

const control = "$CONTROL/dynamic-security/v1";
const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
const unavailable = () =>
  Object.assign(new Error("Broker unavailable. Retry the operation."), {
    statusCode: 503,
  });

export function deviceAccess(client: MqttClient) {
  type Response = {
    correlationData: string;
    error?: string;
    data?: { role: ReturnType<typeof sensorRole> };
  };
  const pending = new Map<string, (response: Response) => void>();
  client.on("message", (topic, payload) => {
    if (topic !== control + "/response") return;
    const { responses } = JSON.parse(payload.toString());
    for (const response of responses)
      pending.get(response.correlationData)?.(response);
  });

  async function command(
    command: string,
    params: object,
    ignoredError?: string,
  ) {
    if (!client.connected) throw unavailable();
    const correlationData = randomUUID();
    const request = JSON.stringify({
      commands: [{ command, ...params, correlationData }],
    });
    const response = await new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(correlationData);
        reject(unavailable());
      }, 5000);
      pending.set(correlationData, (result) => {
        clearTimeout(timer);
        pending.delete(correlationData);
        resolve(result);
      });
      // Avoid queued credential changes being replayed after a reconnect.
      client.publish(control, request, { qos: 0 });
    });
    if (response.error && response.error !== ignoredError) {
      console.error(command, response.error);
      throw unavailable();
    }
    return response;
  }

  function sensorRole(username: string) {
    const base = "aerosentinel/sensors/" + username;
    return {
      rolename: "sensor-" + username,
      acls: [
        ...["events", "health", "info", "metrics"].map((topic) => ({
          acltype: "publishClientSend",
          topic: base + "/" + topic,
          allow: true,
        })),
        { acltype: "subscribeLiteral", topic: base + "/acks", allow: true },
        { acltype: "subscribeLiteral", topic: base + "/commands", allow: true },
      ],
    };
  }

  // Existing broker roles survive deployments and credential rotation.
  client.on("connect", async () => {
    try {
      const { rows } = await db.query(
        "SELECT device_id FROM nodes WHERE enabled",
      );
      for (const { device_id } of rows) {
        const { rolename, acls } = sensorRole(device_id);
        const { data } = await command(
          "getRole",
          { rolename },
          "Role not found",
        );
        if (!data) continue;
        const current = data.role.acls;
        const missing = acls.filter(
          (acl) =>
            !current.some(
              (entry) =>
                entry.topic === acl.topic && entry.acltype === acl.acltype,
            ),
        );
        if (missing.length)
          await command("modifyRole", {
            rolename,
            acls: [...current, ...missing],
          });
      }
    } catch (error) {
      console.error("Sensor role update failed", error);
    }
  });

  // Serialize redemption, revocation and reissue for each device.
  async function locked<T>(fn: (query: import("pg").PoolClient) => Promise<T>) {
    const tx = await db.connect();
    try {
      await tx.query("BEGIN");
      const result = await fn(tx);
      await tx.query("COMMIT");
      return result;
    } catch (err) {
      await tx.query("ROLLBACK");
      throw err;
    } finally {
      tx.release();
    }
  }

  async function manage(
    username: string,
    action: "token" | "disable" | "rotate",
  ) {
    return locked(async (tx) => {
      const row = await tx.query(
        "SELECT enabled FROM nodes WHERE device_id=$1 FOR UPDATE",
        [username],
      );
      if (!row.rowCount)
        throw Object.assign(new Error("Unknown node"), { statusCode: 404 });
      const revoke = action !== "token";
      if (revoke)
        await command("disableClient", { username }, "Client not found");
      const token =
        action === "disable" ? null : randomBytes(32).toString("hex");
      await tx.query(
        `UPDATE nodes SET enabled=enabled AND NOT $2,
        token_hash=$3, token_expires=CASE WHEN $3::text IS NULL THEN NULL ELSE now()+interval '15 minutes' END
        WHERE device_id=$1`,
        [username, revoke, token && digest(token)],
      );
      if (revoke) clearMetrics(username);
      return token;
    });
  }

  async function enroll(token: string) {
    return locked(async (tx) => {
      const { rows } = await tx.query(
        `SELECT device_id,zone_id FROM nodes
        WHERE token_hash=$1 AND token_expires>now() FOR UPDATE`,
        [digest(token)],
      );
      if (!rows.length)
        throw Object.assign(new Error("Invalid or expired token"), {
          statusCode: 403,
        });
      const { device_id: username, zone_id } = rows[0];
      const rolename = "sensor-" + username;
      const password = randomBytes(32).toString("hex");
      const role = sensorRole(username);
      const existing = await command("createRole", role, "Role already exists");
      if (existing.error) await command("modifyRole", role);
      const exists = await command(
        "createClient",
        { username, clientid: username, password, roles: [{ rolename }] },
        "Client already exists",
      );
      if (exists.error) {
        await command("disableClient", { username });
        await command("setClientPassword", { username, password });
        await command("enableClient", { username });
      }
      await tx.query(
        `UPDATE nodes SET enabled=true, enrolled_at=now(),system_info=NULL,sources='[]',health_until=NULL,last_seen=NULL,pending=NULL,
        token_hash=NULL,token_expires=NULL WHERE device_id=$1`,
        [username],
      );
      clearMetrics(username);
      return { device_id: username, zone_id, password };
    });
  }
  async function change(
    username: string,
    edit: { device_id?: string; zone_id?: string } | null,
  ) {
    return locked(async (tx) => {
      const {
        rows: [node],
      } = await tx.query(
        "SELECT zone_id, enrolled_at FROM nodes WHERE device_id=$1 FOR UPDATE",
        [username],
      );
      if (!node)
        throw Object.assign(new Error("Unknown sensor"), { statusCode: 404 });
      const id = edit?.device_id ?? username;
      const zone = edit?.zone_id ?? node.zone_id;
      if (edit && id === username && zone === node.zone_id) return;
      if (edit) {
        await tx.query(
          `UPDATE nodes SET device_id=$2, zone_id=$3, enrolled_at=NULL,
           health_until=NULL,last_seen=NULL, system_info=NULL, sources='[]', pending=NULL,
           token_hash=NULL, token_expires=NULL WHERE device_id=$1`,
          [username, id, zone],
        );
      } else {
        await tx.query("DELETE FROM nodes WHERE device_id=$1", [username]);
      }
      if (node.enrolled_at)
        await command("disableClient", { username }, "Client not found");
      clearMetrics(username);
    });
  }
  return { manage, enroll, change };
}
