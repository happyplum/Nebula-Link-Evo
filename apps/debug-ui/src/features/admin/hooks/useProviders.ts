import { useQuery } from '@tanstack/react-query';
import { adminApi } from '../api/admin.js';

export function useProviders(draftId?: string) {
  return useQuery({
    queryKey: ['admin', 'providers', draftId ?? 'active'],
    queryFn: () => adminApi.providers(draftId),
    retry: 1,
  });
}
