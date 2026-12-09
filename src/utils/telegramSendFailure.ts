export function telegramSendFailure(error: unknown): { status?: number; retryAfter?: number } {
  if (typeof error !== 'object' || error === null) return {};
  const apiError = error as {
    status?: number;
    retryAfter?: number;
    response?: { statusCode?: number; body?: { error_code?: number; parameters?: { retry_after?: number } } };
  };
  const retryAfter = apiError.retryAfter ?? apiError.response?.body?.parameters?.retry_after;
  return {
    status: apiError.status ?? apiError.response?.statusCode ?? apiError.response?.body?.error_code,
    retryAfter: typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
  };
}
