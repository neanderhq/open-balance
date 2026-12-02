export async function handler(event) {
  const token = event?.token;
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
    throw new Error("Reminder callback has no valid credential.");
  }

  const url = URL.parse(process.env.OPEN_BALANCE_TICK_URL ?? "");
  if (
    !url || url.protocol !== "https:" || url.username || url.password
    || url.search || url.hash || url.pathname !== "/api/jobs/tick"
  ) {
    throw new Error("Reminder callback needs the published HTTPS app.");
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    throw new Error("Reminder callback could not reach the app.");
  }
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Reminder callback returned HTTP ${response.status}.`);
}
