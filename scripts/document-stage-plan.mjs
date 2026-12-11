export const stageImages = {
  postgres: 'pgvector/pgvector:pg17@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061',
  redis: 'redis:7-alpine@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe',
  'office-preview': 'gotenberg/gotenberg:8.37.0@sha256:f29984bd1e226bf1b93ba90af06000afa8b315853e99d27b9aaa41b93f15c769',
};

export function stagePhase(phase) {
  if (!['load', 'growth', 'ui', 'auth'].includes(phase)) throw new Error('Stage phase must be load, growth, ui or auth');
  if (phase === 'auth') return { sessions: 10, timeoutMs: 1200000 };
  if (phase === 'ui') return { sessions: 2, samples: 20, bodyBytes: 2097152, visibleP95Ms: 2000, editableMs: 3000, timeoutMs: 1200000 };
  return phase === 'load' ? { sessions: 10, commits: 100, bodyBytes: 65536, timeoutMs: 1200000 }
    : { sessions: 1, durationMs: 3600000, intervalMs: 1500, bodyBytes: 65536, timeoutMs: 3900000 };
}

export function stageCompose(candidateConfig, image, jwt, frontendImage, analyses) {
  const config = structuredClone(candidateConfig);
  // Resolved Compose defaults must not retain another project's resource names.
  delete config.name;
  for (const resources of [config.networks, config.volumes]) {
    for (const resource of Object.values(resources ?? {})) {
      if (!resource) continue;
      if (resource.external) throw new Error('Stage cannot use external resources');
      delete resource.name;
    }
  }
  const services = {};
  for (const name of ['postgres', 'backend', 'office-preview', 'plantuml', ...(frontendImage ? ['frontend'] : [])]) {
    if (!config.services[name]) throw new Error(`Candidate lacks ${name}`);
    services[name] = config.services[name];
    services[name].restart = 'no';
    delete services[name].ports;
    if (stageImages[name]) services[name].image = stageImages[name];
  }
  for (const name of ['mermaid', 'plantuml']) {
    const analysis = analyses?.[name];
    if (!analysis?.service) throw new Error(`Candidate lacks ${name} analysis runtime`);
    if (!/^sha256:[a-f0-9]{64}$/.test(analysis.image)) throw new Error(`Invalid ${name} analysis image ID`);
    if (['ports', 'volumes', 'configs'].some((key) => analysis.service[key]?.length))
      throw new Error(`Private ${name} analysis must not publish ports or mount host data`);
    services[name] = structuredClone(analysis.service);
    Object.assign(services[name], { image: analysis.image, restart: 'no', networks: { [name]: null } });
    delete services[name].build;
    config.networks[name] = { internal: true };
  }
  delete config.configs?.['plantuml-renderer'];
  services.redis = { image: stageImages.redis, command: ['redis-server', '--save', '', '--appendonly', 'no'], networks: { default: null }, restart: 'no' };
  const backend = services.backend;
  backend.image = image;
  if (Array.isArray(backend.networks)) backend.networks = Object.fromEntries(backend.networks.map((name) => [name, null]));
  backend.networks = { ...backend.networks, mermaid: null, plantuml: null };
  backend.depends_on = { ...backend.depends_on, mermaid: { condition: 'service_healthy' }, plantuml: { condition: 'service_healthy' } };
  backend.environment = { ...backend.environment, JWT_SECRET: jwt, APP_ENV: 'development',
    MULTICA_DEV_VERIFICATION_CODE: '888888', MERMAID_ANALYSIS_URL: 'http://mermaid:8080', PLANTUML_URL: 'http://plantuml:8080', REDIS_URL: 'redis://redis:6379/0',
    LOCAL_UPLOAD_DIR: '/app/data/uploads', DO_NOT_TRACK: 'true', S3_BUCKET: '',
    RESEND_API_KEY: '', SMTP_HOST: '', MULTICA_CLOUD_URL: '' };
  if (frontendImage) {
    services.frontend.image = frontendImage;
    services.frontend.environment = { ...services.frontend.environment, REMOTE_API_URL: 'http://backend:8080',
      NEXT_PUBLIC_API_URL: '', NEXT_PUBLIC_WS_URL: '', DOCS_URL: '', GOOGLE_ANALYTICS_ID: '' };
    Object.assign(backend.environment, { FRONTEND_ORIGIN: 'http://127.0.0.1:13044',
      CORS_ALLOWED_ORIGINS: 'http://127.0.0.1:13044', MULTICA_APP_URL: 'http://127.0.0.1:13044' });
  }
  config.services = services;
  for (const network of Object.values(config.networks)) network.internal = true;
  return config;
}
