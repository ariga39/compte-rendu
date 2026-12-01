import { Schema } from 'effect';
import { ModelRouteId } from '@compte-rendu/contracts';

export const RouteId = ModelRouteId.check(
  Schema.makeFilter(
    (routeId) => !routeId.split('/').some((segment) => segment === '.' || segment === '..'),
    { expected: 'route id without standalone dot segments' },
  ),
);

export const ProviderSlug = Schema.Union([
  Schema.Literals(['native:openai']),
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)),
]);

export const CredentialAlias = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
);
