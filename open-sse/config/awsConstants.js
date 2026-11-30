// === AWS Signature Version 4 ===
// Protocol constants for utils/awsSigv4.js. These are fixed by the SigV4 spec, not by any
// provider, so they live here rather than in a registry entry.
export const AWS_SIGV4 = {
  algorithm: "AWS4-HMAC-SHA256",
  terminator: "aws4_request",
  keyPrefix: "AWS4",
  dateHeader: "x-amz-date",
  securityTokenHeader: "x-amz-security-token",
};

// === AWS EventStream framing ===
// Protocol-level bounds shared by Kiro's CodeWhisperer stream and any other AWS EventStream
// consumer, so frame parsing limits cannot drift apart.
export const AWS_EVENTSTREAM = {
  maxMessageBytes: 24 * 1024 * 1024,
  maxHeadersBytes: 128 * 1024,
};
