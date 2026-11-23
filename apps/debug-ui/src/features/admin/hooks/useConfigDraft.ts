import { useQuery } from '@tanstack/react-query';
import { adminApi } from '../api/admin.js';

export function useConfigDraft() {
  return useQuery({
    queryKey: ['admin', 'config', 'draft'],
    queryFn: adminApi.getDraft,
    retry: 1,
  });
}
