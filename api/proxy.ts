import { proxyRequest, validateProxyEnvironment } from '../server/vercel-proxy.js';

export default {
  fetch(request: Request): Promise<Response> {
    // No browser imports, build arguments or secret-bearing configuration artifacts.
    return proxyRequest(request, () => validateProxyEnvironment(process.env));
  },
};
