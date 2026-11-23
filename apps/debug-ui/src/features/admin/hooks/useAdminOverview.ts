import { useQuery } from '@tanstack/react-query';
import { adminApi } from '../api/admin.js';
export function useAdminOverview() {
  return useQuery({
    queryKey: ['admin', 'overview'],
    queryFn: async () => {
      return adminApi.overview();
    },
    retry: 1,
  });
}
