const PRIMUS_CONNECTIVITY_FAILURE =
  /primus_unreachable|primus_identity_initialization_failed[\s\S]*fetch_error|\b10003\b[\s\S]*PrimusServerNetworkError|\b10004\b[\s\S]*TlsNetworkError/i;

export function isPrimusConnectivityFailure(text: string | undefined): boolean {
  return Boolean(text && PRIMUS_CONNECTIVITY_FAILURE.test(text));
}
