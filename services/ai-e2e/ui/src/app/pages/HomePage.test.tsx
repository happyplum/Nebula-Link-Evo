import { beforeEach, describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { HomePage } from './HomePage.js';

const { useProjectsMock } = vi.hoisted(() => ({ useProjectsMock: vi.fn() }));

vi.mock('../../features/project/store/projectApi.js', () => ({
  useProjects: useProjectsMock,
  useCreateProject: () => ({ mutate: vi.fn(), isPending: false }),
}));

describe('HomePage', () => {
  beforeEach(() => {
    useProjectsMock.mockReturnValue({ data: [], isLoading: false, isError: false, refetch: vi.fn() });
  });

  it('renders the semantic workspace entry', () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText('Semantic E2E 工作台')).toBeInTheDocument();
    expect(screen.getByText(/从 PRD 到可见浏览器执行/)).toBeInTheDocument();
  });

  it('renders the three metric cards', () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText('Semantic 项目')).toBeInTheDocument();
    expect(screen.getByText('已验证版本')).toBeInTheDocument();
    expect(screen.getByText('需要处理')).toBeInTheDocument();
  });

  it('renders the semantic project create button', () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(screen.getByText('创建项目并开始编排')).toBeInTheDocument();
  });

  it('does not report zero projects when the project API fails', () => {
    useProjectsMock.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: vi.fn(),
    });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getAllByText('—')).toHaveLength(3);
    expect(screen.getByRole('alert')).toHaveTextContent('项目数据加载失败');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('shows an unknown loading value before the first project response', () => {
    useProjectsMock.mockReturnValue({
      data: undefined,
      isLoading: true,
      isError: false,
      refetch: vi.fn(),
    });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getAllByText('…')).toHaveLength(3);
    expect(screen.queryByText('0')).not.toBeInTheDocument();
  });

  it('shows zero when the project request succeeds with an empty list', () => {
    useProjectsMock.mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getAllByText('0')).toHaveLength(3);
  });
});
