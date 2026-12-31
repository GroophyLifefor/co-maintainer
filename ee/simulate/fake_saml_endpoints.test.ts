import assert from "node:assert/strict";
import { createHash, createVerify } from "node:crypto";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { startFakeSaml, type FakeSaml, type SamlFaults } from "./fake_saml.ts";

const ACS = "http://127.0.0.1:9/saml/acs?a=1&b=2";
const START = Date.UTC(2027, 0, 1);
const DS = "http://www.w3.org/2000/09/xmldsig#";
const SAML = "urn:oasis:names:tc:SAML:2.0:assertion";

async function withIdp(run: (idp: FakeSaml) => Promise<void>): Promise<void> {
  const idp = await startFakeSaml({
    audience: "https://sp.example",
    acsUrl: ACS,
    users: [
      {
        nameId: "ada@corp.test",
        email: "ada@corp.test",
        name: "Ada <A>",
        groups: ["eng"],
      },
    ],
  });
  try {
    await run(idp);
  } finally {
    await idp.close();
  }
}

function ssoUrl(idp: FakeSaml, relay?: string): string {
  const request = deflateRawSync('<AuthnRequest ID="_q1"/>').toString("base64");
  const query = new URLSearchParams({ SAMLRequest: request });
  if (relay !== undefined) query.set("RelayState", relay);
  return `${idp.ssoUrl}?${query}`;
}

async function answer(url: string, method = "GET") {
  const reply = await fetch(url, { method });
  return [reply.status, reply.headers.get("content-type"), await reply.text()];
}

const decode = (response: string) =>
  Buffer.from(response, "base64").toString("utf8");

/** The values that are random on every run, replaced by their names. */
const steady = (xml: string) =>
  xml
    .replace(/_r[0-9a-f]{16}/g, "RESPONSE")
    .replace(/_a[0-9a-f]{16}/g, "ASSERTION")
    .replace(/_s[0-9a-f]{12}/g, "SESSION")
    .replace(/(<ds:DigestValue>)[^<]+/g, "$1DIGEST")
    .replace(/(<ds:SignatureValue>)[^<]+/g, "$1VALUE")
    .replace(/(<ds:KeyValue>)[^<]+/g, "$1KEY");

type Expected = {
  issuer: string;
  nameId?: string;
  email?: string;
  name?: string;
  audience?: string;
  recipient?: string;
  start?: string;
  end?: string;
  signature?: string;
  inResponseTo?: boolean;
};

function assertionXml(e: Expected): string {
  const nameId = e.nameId ?? "ada@corp.test";
  const end = e.end ?? "2027-01-01T00:05:00Z";
  const answers = e.inResponseTo === false ? "" : 'InResponseTo="_q1" ';
  const attribute = (n: string, v: string) =>
    `<saml:Attribute Name="${n}"><saml:AttributeValue>${v}</saml:AttributeValue></saml:Attribute>`;
  return (
    `<saml:Assertion xmlns:saml="${SAML}" ID="ASSERTION" IssueInstant="2027-01-01T00:00:00Z" Version="2.0">` +
    `<saml:Issuer>${e.issuer}</saml:Issuer>` +
    (e.signature ?? "") +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${nameId}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData ${answers}NotOnOrAfter="${end}" Recipient="${e.recipient ?? ACS.replace("&", "&amp;")}"></saml:SubjectConfirmationData></saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${e.start ?? "2026-12-31T23:59:00Z"}" NotOnOrAfter="${end}"><saml:AudienceRestriction><saml:Audience>${e.audience ?? "https://sp.example"}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="2027-01-01T00:00:00Z" SessionIndex="SESSION" SessionNotOnOrAfter="2027-01-01T01:00:00Z"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `<saml:AttributeStatement>` +
    attribute("email", e.email ?? "ada@corp.test") +
    attribute("name", e.name ?? "Ada &lt;A&gt;") +
    attribute("group", "eng") +
    `</saml:AttributeStatement></saml:Assertion>`
  );
}

function signatureXml(keyInfo = ""): string {
  return (
    `<ds:Signature xmlns:ds="${DS}"><ds:SignedInfo xmlns:ds="${DS}">` +
    `<ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:CanonicalizationMethod>` +
    `<ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"></ds:SignatureMethod>` +
    `<ds:Reference URI="#ASSERTION">` +
    `<ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></ds:Transform>` +
    `<ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"></ds:Transform></ds:Transforms>` +
    `<ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"></ds:DigestMethod>` +
    `<ds:DigestValue>DIGEST</ds:DigestValue></ds:Reference></ds:SignedInfo>` +
    `<ds:SignatureValue>VALUE</ds:SignatureValue>${keyInfo}</ds:Signature>`
  );
}

function responseXml(
  issuer: string,
  assertions: string,
  inResponseTo = true,
): string {
  return (
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="${SAML}" Destination="${ACS.replace("&", "&amp;")}" ID="RESPONSE" ` +
    (inResponseTo ? 'InResponseTo="_q1" ' : "") +
    `IssueInstant="2027-01-01T00:00:00Z" Version="2.0">` +
    `<saml:Issuer>${issuer}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"></samlp:StatusCode></samlp:Status>` +
    assertions +
    `</samlp:Response>`
  );
}

/** The digest and the signature are over the bytes that were sent. */
function checkSignature(xml: string, publicKey: string): boolean {
  const signature = /<ds:Signature [\s\S]*<\/ds:Signature>/.exec(xml)![0];
  const assertion = /<saml:Assertion [\s\S]*<\/saml:Assertion>/.exec(xml)![0];
  const digest = createHash("sha256")
    .update(assertion.replace(signature, ""))
    .digest("base64");
  assert.ok(signature.includes(`<ds:DigestValue>${digest}</ds:DigestValue>`));
  return createVerify("RSA-SHA256")
    .update(/<ds:SignedInfo [\s\S]*<\/ds:SignedInfo>/.exec(signature)![0])
    .verify(
      publicKey,
      /<ds:SignatureValue>([^<]+)/.exec(signature)![1]!,
      "base64",
    );
}

async function signedIn(idp: FakeSaml, relay?: string) {
  const [status, type, body] = await answer(ssoUrl(idp, relay));
  assert.deepEqual([status, type], [200, "application/json"]);
  return JSON.parse(body as string) as Record<string, string>;
}

test("metadata, an unknown path and the request log", async () => {
  await withIdp(async (idp) => {
    const id = idp.entityId;
    assert.equal(idp.ssoUrl, `${id}/sso`);
    assert.equal(idp.sloUrl, `${id}/slo`);
    assert.equal(idp.metadataUrl, `${id}/metadata`);
    const key = idp.publicKey;
    assert.deepEqual(await answer(idp.metadataUrl, "POST"), [
      200,
      "application/xml",
      `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${id}">` +
        `<md:IDPSSODescriptor><md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="${DS}"><ds:KeyValue>${key}</ds:KeyValue></ds:KeyInfo></md:KeyDescriptor>` +
        `<md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${id}/sso"></md:SingleSignOnService>` +
        `<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="${id}/slo"></md:SingleLogoutService>` +
        `</md:IDPSSODescriptor></md:EntityDescriptor>`,
    ]);
    for (const path of ["/", "/metadata/", "/sso/x"]) {
      assert.deepEqual(await answer(id + path), [
        404,
        "text/plain",
        "not found",
      ]);
    }
    assert.deepEqual(idp.requests, [
      "POST /metadata",
      "GET /",
      "GET /metadata/",
      "GET /sso/x",
    ]);
  });
});

test("sso: the answer, its failures and the sign-out", async () => {
  await withIdp(async (idp) => {
    assert.deepEqual(await answer(idp.ssoUrl), [
      400,
      "text/plain",
      "no request",
    ]);
    assert.deepEqual(await answer(`${idp.ssoUrl}?SAMLRequest=%%%`), [
      400,
      "text/plain",
      "bad request",
    ]);
    const plain = await signedIn(idp);
    assert.deepEqual(Object.keys(plain), ["acsUrl", "samlResponse"]);
    assert.equal(plain.acsUrl, ACS);
    const relayed = await signedIn(idp, "back");
    assert.deepEqual(Object.keys(relayed), [
      "acsUrl",
      "samlResponse",
      "relayState",
    ]);
    assert.equal(relayed.relayState, "back");
    const index = /SessionIndex="([^"]+)"/.exec(
      decode(plain.samlResponse!),
    )![1]!;
    const signOut = `${idp.sloUrl}?SessionIndex=${index}`;
    assert.deepEqual(await answer(signOut), [
      200,
      "application/json",
      '{"loggedOut":true}',
    ]);
    assert.equal(idp.isSessionActive(index), false);
    assert.deepEqual(await answer(signOut), [
      200,
      "application/json",
      '{"loggedOut":false}',
    ]);
    assert.throws(() => idp.signInAs("eve@corp.test"), {
      message: "no such fake user: eve@corp.test",
    });
  });
});

test("the response is the same, byte for byte, with each fault", async () => {
  const cases: [keyof SamlFaults | "none", (id: string) => string][] = [
    ["none", (issuer) => assertionXml({ issuer, signature: signatureXml() })],
    [
      "signedByStranger",
      (issuer) =>
        assertionXml({
          issuer,
          signature: signatureXml(
            "<ds:KeyInfo><ds:KeyValue>KEY</ds:KeyValue></ds:KeyInfo>",
          ),
        }),
    ],
    [
      "wrongAudience",
      (issuer) =>
        assertionXml({
          issuer,
          audience: "https://another.example/sp",
          signature: signatureXml(),
        }),
    ],
    [
      "wrongRecipient",
      (issuer) =>
        assertionXml({
          issuer,
          recipient: `${ACS.replace("&", "&amp;")}/other`,
          signature: signatureXml(),
        }),
    ],
    [
      "wrongIssuer",
      (issuer) =>
        assertionXml({
          issuer: `${issuer}/other`,
          signature: signatureXml(),
        }),
    ],
    [
      "tamperAfterSigning",
      (issuer) =>
        assertionXml({
          issuer,
          nameId: "admin@corp.test",
          signature: signatureXml(),
        }),
    ],
    [
      "wrapping",
      (issuer) =>
        assertionXml({
          issuer,
          nameId: "admin@example.test",
          email: "admin@example.test",
          name: "Admin",
        }) + assertionXml({ issuer, signature: signatureXml() }),
    ],
    ["unsigned", (issuer) => assertionXml({ issuer })],
    [
      "expired",
      (issuer) =>
        assertionXml({
          issuer,
          start: "2026-12-31T22:59:00Z",
          end: "2026-12-31T23:59:00Z",
          signature: signatureXml(),
        }),
    ],
  ];
  for (const [fault, expected] of cases) {
    await withIdp(async (idp) => {
      assert.equal(idp.now(), START);
      if (fault !== "none") idp.faults[fault] = true;
      const xml = decode((await signedIn(idp)).samlResponse!);
      assert.equal(
        steady(xml),
        responseXml(idp.entityId, expected(idp.entityId)),
        fault,
      );
      if (fault === "none") {
        assert.equal(checkSignature(xml, idp.publicKey), true);
      }
      if (fault === "signedByStranger") {
        const stranger = /<ds:KeyValue>([^<]+)/.exec(xml)![1]!;
        assert.equal(checkSignature(xml, stranger), true);
        assert.equal(checkSignature(xml, idp.publicKey), false);
      }
    });
  }
});

test("a response without the request's id, and an unprompted one", async () => {
  await withIdp(async (idp) => {
    const unprompted = idp.unsolicited();
    assert.equal(unprompted.acsUrl, ACS);
    assert.equal(
      steady(decode(unprompted.samlResponse)),
      responseXml(
        idp.entityId,
        assertionXml({
          issuer: idp.entityId,
          inResponseTo: false,
          signature: signatureXml(),
        }),
        false,
      ),
    );
    idp.faults.omitInResponseTo = true;
    assert.equal(
      steady(decode((await signedIn(idp)).samlResponse!)),
      responseXml(
        idp.entityId,
        assertionXml({ issuer: idp.entityId, signature: signatureXml() }),
        false,
      ),
    );
  });
});
