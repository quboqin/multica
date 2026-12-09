export function stageAuthRequest(request: () => Promise<Response>, onWait: (milliseconds: number) => void, wait?: (milliseconds: number) => Promise<unknown>): Promise<Response>;
