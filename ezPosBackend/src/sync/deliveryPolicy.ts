export function authRequired(status?:number) {
  return status===401 || status===403 || status===426;
}

export function retryDelay(attempt:number,minimum=0) {
  const bound = Math.min(600_000,1000*2**Math.min(attempt,10));
  return Math.max(minimum,Math.ceil(bound*(0.5+0.5*Math.random())));
}

// A transport interruption has no definitive business outcome. Keep the
// original ID and proof eligible even after a long network outage.
export function deliveryFailure(error:unknown,attempts:number) {
  const cause=error as {status?:number;retryMs?:number}|null;
  const status=cause?.status;
  if (authRequired(status)) throw error;
  return {
    review:!!status && [400,404,405,409,410,413,415,422].includes(status),
    delay:retryDelay(attempts+1,status===429 ? cause?.retryMs || 60_000 : 0),
    stop:!status || status===429 || status>=500,
  };
}
