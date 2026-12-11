import type { Feedback } from "../disputes/contract";
import {
  id,
  parseAssessment,
  record,
  uuid,
  type AssessmentRequest,
} from "./contract";

type CallbackKey = { id: string; secret: Buffer };
export type Integration = { tenantId: string; integrationId: string };
export type RiskProfile = Integration & {
  endpoint: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  callbackKeys: CallbackKey[];
  deviceRef: string;
};

function endpoint(value: string | undefined, production: boolean) {
  if (!value || !URL.canParse(value))
    throw new Error("Invalid risk service endpoint");
  const url = new URL(value);
  const local =
    !production && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Invalid risk service endpoint");
  return url;
}

function key(
  keyId: string | undefined,
  secret: string | undefined,
): CallbackKey {
  if (!id(keyId) || !secret || !/^[a-f0-9]{64}$/i.test(secret))
    throw new Error("Invalid callback key configuration");
  return { id: keyId, secret: Buffer.from(secret, "hex") };
}

export function loadRiskProfile(env: NodeJS.ProcessEnv): RiskProfile {
  const {
    FRAUD_TENANT_ID,
    FRAUD_INTEGRATION_ID,
    FRAUD_CLIENT_ID,
    FRAUD_CLIENT_SECRET,
  } = env;
  if (
    !FRAUD_TENANT_ID ||
    !uuid.test(FRAUD_TENANT_ID) ||
    !id(FRAUD_INTEGRATION_ID) ||
    !id(FRAUD_CLIENT_ID) ||
    !FRAUD_CLIENT_SECRET
  )
    throw new Error("Missing risk integration identity");
  const callbackKeys = [
    key(env.FRAUD_CALLBACK_KEY_ID, env.FRAUD_CALLBACK_SECRET),
  ];
  if (
    env.FRAUD_CALLBACK_PREVIOUS_KEY_ID ||
    env.FRAUD_CALLBACK_PREVIOUS_SECRET
  ) {
    const previous = key(
      env.FRAUD_CALLBACK_PREVIOUS_KEY_ID,
      env.FRAUD_CALLBACK_PREVIOUS_SECRET,
    );
    if (previous.id === callbackKeys[0]?.id)
      throw new Error("Duplicate callback key ID");
    callbackKeys.push(previous);
  }
  const deviceRef = env.FRAUD_SYNTHETIC_DEVICE_REF ?? "synthetic-device-01";
  if (!/^synthetic-[A-Za-z0-9][A-Za-z0-9._:-]{0,117}$/.test(deviceRef))
    throw new Error("Invalid synthetic device reference");
  const base = endpoint(env.FRAUD_ENGINE_URL, env.NODE_ENV === "production");
  if (base.pathname !== "/")
    throw new Error("Expected the risk service origin");
  return {
    tenantId: FRAUD_TENANT_ID.toLowerCase(),
    integrationId: FRAUD_INTEGRATION_ID,
    endpoint: new URL("/v1/assessments", base).href,
    tokenUrl: endpoint(env.FRAUD_TOKEN_URL, env.NODE_ENV === "production").href,
    clientId: FRAUD_CLIENT_ID,
    clientSecret: FRAUD_CLIENT_SECRET,
    callbackKeys,
    deviceRef,
  };
}

export class PermanentRiskError extends Error {}

function createRiskAccess(profile: RiskProfile, scopes: string) {
  let token: { value: string; refreshAt: number } | undefined;
  let refreshing: Promise<string> | undefined;
  async function authenticate() {
    const response = await fetch(profile.tokenUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1600),
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: profile.clientId,
        client_secret: profile.clientSecret,
        scope: scopes,
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Risk service authorization unavailable");
    }
    const body: unknown = await response.json();
    if (
      !record(body) ||
      typeof body.access_token !== "string" ||
      !/^[A-Za-z0-9._~+/=-]{1,8192}$/.test(body.access_token) ||
      typeof body.expires_in !== "number" ||
      !Number.isFinite(body.expires_in) ||
      body.expires_in <= 0
    )
      throw new Error("Invalid risk service token");
    token = {
      value: body.access_token,
      refreshAt:
        Date.now() + Math.max(0, Math.min(body.expires_in - 5, 120)) * 1000,
    };
    return token.value;
  }
  function accessToken() {
    if (token && token.refreshAt > Date.now())
      return Promise.resolve(token.value);
    refreshing ??= authenticate().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }

  return {
    accessToken,
    invalidate(access: string) {
      if (token?.value === access) token = undefined;
    },
  };
}

export function createRiskClient(profile: RiskProfile) {
  const { accessToken, invalidate } = createRiskAccess(
    profile,
    "identity-audience assessments:read assessments:write",
  );

  async function request(
    url: URL,
    init: RequestInit,
    receipt: boolean,
    traceparent?: string,
  ) {
    const access = await accessToken();
    const response = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(1600),
      headers: {
        ...init.headers,
        Authorization: "Bearer " + access,
        ...(traceparent ? { traceparent } : {}),
      },
    });
    if (response.status !== (receipt ? 202 : 200)) {
      await response.body?.cancel();
      if (response.status === 401) invalidate(access);
      if (response.status === 404 && !receipt) return;
      if ([400, 403, 409, 413].includes(response.status))
        throw new PermanentRiskError("Risk service rejected the intent");
      throw new Error("Risk service is unavailable");
    }
    const data: unknown = await response.json();
    const found = parseAssessment(data, receipt);
    if (!found) throw new PermanentRiskError("Invalid assessment response");
    return found;
  }

  return {
    submit(payload: AssessmentRequest, key: string, traceparent?: string) {
      return request(
        new URL(profile.endpoint),
        {
          method: "POST",
          body: JSON.stringify(payload),
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
        },
        true,
        traceparent,
      );
    },
    lookup(payload: AssessmentRequest, traceparent?: string) {
      const url = new URL(profile.endpoint);
      url.search = new URLSearchParams({
        externalOrderId: payload.externalOrderId,
        orderVersion: String(payload.orderVersion),
      }).toString();
      return request(url, { method: "GET" }, false, traceparent);
    },
  };
}

export type RiskClient = ReturnType<typeof createRiskClient>;

export function createFeedbackClient(profile: RiskProfile) {
  const { accessToken, invalidate } = createRiskAccess(
    profile,
    "identity-audience assessments:feedback",
  );
  return async (
    feedback: Feedback,
    key: string,
    traceparent?: string,
  ): Promise<void> => {
    const access = await accessToken();
    const response = await fetch(new URL("/v1/feedback", profile.endpoint), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1600),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + access,
        "Idempotency-Key": key,
        ...(traceparent ? { traceparent } : {}),
      },
      body: JSON.stringify(feedback),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      if (response.status === 401) invalidate(access);
      if ([400, 403, 404, 409, 413, 422].includes(response.status))
        throw new PermanentRiskError("Risk service rejected feedback");
      throw new Error("Feedback delivery unavailable");
    }
    const receipt: unknown = await response.json();
    if (
      !record(receipt) ||
      receipt.externalFeedbackId !== feedback.externalFeedbackId ||
      receipt.revision !== feedback.revision
    )
      throw new PermanentRiskError("Invalid feedback receipt");
  };
}
