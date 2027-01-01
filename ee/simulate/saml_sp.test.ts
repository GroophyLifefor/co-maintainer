import assert from "node:assert/strict";
import {
  createHash,
  createSign,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { test } from "node:test";
import {
  SamlError,
  verifyResponse,
  type SpConfig,
  type VerifyContext,
} from "./saml_sp.ts";

const NOW = Date.UTC(2027, 0, 1);
const keys = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const published = keys();
const stranger = keys();

const sp: SpConfig = {
  entityId: "https://sp.example",
  acsUrl: "https://sp.example/acs",
  idpEntityId: "https://idp.example",
  idpSsoUrl: "https://idp.example/sso",
  idpPublicKey: String(
    published.publicKey.export({ type: "spki", format: "pem" }),
  ),
};

/** What a response says. Each field left out keeps its accepted value. */
type Shape = {
  root?: string;
  destination?: string;
  status?: string;
  answers?: string;
  extraAssertion?: string;
  unsigned?: boolean;
  noSignatureValue?: boolean;
  key?: KeyObject;
  id?: string;
  reference?: string;
  changedAfterSigning?: boolean;
  issuer?: string;
  notBefore?: string;
  notOnOrAfter?: string;
  audience?: string;
  recipient?: string;
  confirms?: string;
  confirmedUntil?: string;
  nameId?: string;
  attributes?: [string, string][];
  authn?: string;
};

function assertionXml(shape: Shape): string {
  const id = shape.id ?? "_a1";
  const attributes = (
    shape.attributes ?? [
      ["email", "ada@corp.test"],
      ["name", "Ada &lt;A&gt;"],
      ["group", "eng"],
      ["group", "R&amp;D"],
    ]
  )
    .map(
      ([n, v]) =>
        `<saml:Attribute Name="${n}"><saml:AttributeValue>${v}</saml:AttributeValue></saml:Attribute>`,
    )
    .join("");
  const open = `<saml:Assertion${id ? ` ID="${id}"` : ""}>`;
  const body =
    `<saml:Subject><saml:NameID>${shape.nameId ?? "ada@corp.test"}</saml:NameID>` +
    `<saml:SubjectConfirmationData InResponseTo="${shape.confirms ?? "_q1"}" NotOnOrAfter="${shape.confirmedUntil ?? "2027-01-01T00:05:00Z"}" Recipient="${shape.recipient ?? sp.acsUrl}"></saml:SubjectConfirmationData></saml:Subject>` +
    `<saml:Conditions NotBefore="${shape.notBefore ?? "2026-12-31T23:59:00Z"}" NotOnOrAfter="${shape.notOnOrAfter ?? "2027-01-01T00:05:00Z"}">` +
    `<saml:Audience>${shape.audience ?? sp.entityId}</saml:Audience></saml:Conditions>` +
    (shape.authn ??
      `<saml:AuthnStatement SessionIndex="_s1" SessionNotOnOrAfter="2027-01-01T01:00:00Z"></saml:AuthnStatement>`) +
    attributes;
  const issuer = `<saml:Issuer>${shape.issuer ?? sp.idpEntityId}</saml:Issuer>`;
  const close = `</saml:Assertion>`;
  if (shape.unsigned) return open + issuer + body + close;
  const digest = createHash("sha256")
    .update(open + issuer + body + close)
    .digest("base64");
  const info = `<ds:SignedInfo><ds:Reference URI="${shape.reference ?? `#${id}`}"><ds:DigestValue>${digest}</ds:DigestValue></ds:Reference></ds:SignedInfo>`;
  const value = createSign("RSA-SHA256")
    .update(info)
    .sign(shape.key ?? published.privateKey)
    .toString("base64");
  const signature =
    `<ds:Signature>${info}` +
    (shape.noSignatureValue
      ? ""
      : `<ds:SignatureValue>${value}</ds:SignatureValue>`) +
    `</ds:Signature>`;
  const sent = shape.changedAfterSigning ? body + "<saml:Added/>" : body;
  return open + issuer + signature + sent + close;
}

function response(shape: Shape): string {
  const answers = shape.answers ?? "_q1";
  const root = shape.root ?? "samlp:Response";
  const xml =
    `<${root} Destination="${shape.destination ?? sp.acsUrl}"${answers ? ` InResponseTo="${answers}"` : ""}>` +
    `<samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:${shape.status ?? "Success"}"/>` +
    (shape.extraAssertion ?? "") +
    assertionXml(shape) +
    `</${root}>`;
  return Buffer.from(xml, "utf8").toString("base64");
}

function context(used: string[] = []): VerifyContext {
  return {
    expectedRequestId: "_q1",
    now: NOW,
    usedAssertionIds: new Set(used),
  };
}

function refusal(shape: Shape, ctx: VerifyContext): [string, string] {
  try {
    verifyResponse(sp, response(shape), ctx);
  } catch (error) {
    if (error instanceof SamlError) return [error.code, error.message];
    throw error;
  }
  return ["accepted", ""];
}

type Check = {
  code: string;
  message: string;
  shape: Shape;
  used?: string[];
};

const check = (
  code: string,
  message: string,
  shape: Shape,
  used?: string[],
): Check => ({ code, message, shape, ...(used ? { used } : {}) });

/** Every refusal, in the order the checks run. */
const CHECKS: Check[] = [
  check("malformed", "not a SAML response", { root: "other" }),
  check("destination", "the response is for another address", {
    destination: "https://elsewhere.example",
  }),
  check("status", "the provider did not report success", {
    status: "Requester",
  }),
  check("unsolicited", "the response answers no request", { answers: "" }),
  check("in_response_to", "the response answers another request", {
    answers: "_q2",
  }),
  check("assertions", "2 assertions in the response", {
    extraAssertion: "<saml:Assertion></saml:Assertion>",
  }),
  check("unsigned", "the assertion is not signed", { unsigned: true }),
  check("malformed", "the signature is incomplete", {
    noSignatureValue: true,
  }),
  check("signature", "the signature does not match", {
    key: stranger.privateKey,
  }),
  check("malformed", "the assertion has no id", { id: "" }),
  check("reference", "the signature covers another element", {
    reference: "#_other",
  }),
  check("digest", "the assertion was changed after it was signed", {
    changedAfterSigning: true,
  }),
  check("issuer", "wrong issuer", { issuer: "https://elsewhere.example" }),
  check("malformed", "the conditions are incomplete", { notBefore: "soon" }),
  check("not_yet", "not valid yet", { notBefore: "2027-01-01T00:01:00Z" }),
  check("expired", "the assertion has ended", {
    notOnOrAfter: "2026-12-31T23:59:00Z",
  }),
  check("audience", "the assertion is for another service", {
    audience: "https://elsewhere.example",
  }),
  check("recipient", "the assertion is for another address", {
    recipient: "https://elsewhere.example",
  }),
  check("in_response_to", "the assertion answers another request", {
    confirms: "_q2",
  }),
  check("expired", "the confirmation has ended", {
    confirmedUntil: "2026-12-31T23:59:00Z",
  }),
  check("replay", "the assertion was already used", {}, ["_a1"]),
  check("malformed", "no NameID", { nameId: "" }),
];

test("each refusal has its code and text, and comes before every later check", () => {
  CHECKS.forEach((first, i) => {
    assert.deepEqual(
      refusal(first.shape, context(first.used)),
      [first.code, first.message],
      first.message,
    );
    // Everything from here on is wrong at once: the earliest check answers.
    const rest = CHECKS.slice(i).reverse();
    const shape: Shape = Object.assign({}, ...rest.map((c) => c.shape));
    const used = rest.flatMap((c) => c.used ?? []);
    assert.deepEqual(
      refusal(shape, context(used)),
      [first.code, first.message],
      `${first.message}, with every later fault`,
    );
  });
});

test("an accepted response reads into the whole login", () => {
  const ctx = context();
  assert.deepEqual(verifyResponse(sp, response({}), ctx), {
    nameId: "ada@corp.test",
    email: "ada@corp.test",
    name: "Ada <A>",
    groups: ["eng", "R&D"],
    sessionIndex: "_s1",
    sessionNotOnOrAfter: NOW + 3600_000,
    assertionId: "_a1",
  });
  assert.deepEqual([...ctx.usedAssertionIds], ["_a1"]);
  assert.deepEqual(
    verifyResponse(sp, response({ attributes: [], authn: "" }), context()),
    {
      nameId: "ada@corp.test",
      email: undefined,
      name: undefined,
      groups: [],
      sessionIndex: "",
      sessionNotOnOrAfter: 0,
      assertionId: "_a1",
    },
  );
});

test("a refused response uses up its id only when the refusal is the NameID", () => {
  for (const [shape, used] of [
    [{ confirmedUntil: "2026-12-31T23:59:00Z" }, []],
    [{ nameId: "" }, ["_a1"]],
  ] as [Shape, string[]][]) {
    const ctx = context();
    assert.notEqual(refusal(shape, ctx)[0], "accepted");
    assert.deepEqual([...ctx.usedAssertionIds], used);
  }
});

test("the clocks may differ by the skew, 30 seconds unless set", () => {
  const early = { notBefore: "2027-01-01T00:00:30Z" };
  const late = { notOnOrAfter: "2026-12-31T23:59:30Z" };
  const confirmed = { confirmedUntil: "2026-12-31T23:59:30Z" };
  assert.equal(refusal(early, context())[0], "accepted");
  assert.equal(refusal(early, { ...context(), skew: 29 })[0], "not_yet");
  for (const shape of [late, confirmed]) {
    assert.equal(refusal(shape, context())[0], "expired");
    assert.equal(refusal(shape, { ...context(), skew: 31 })[0], "accepted");
  }
});
