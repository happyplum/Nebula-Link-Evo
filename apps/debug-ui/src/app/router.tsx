import { Routes, Route } from 'react-router-dom';
import DebugPage from './pages/DebugPage.js';
import ChatPage from './pages/ChatPage.js';
import { AdminLayout, AdminPage } from '@/features/admin/components/AdminPages.js';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AdminLayout />}>
        <Route path="/overview" element={<AdminPage page="overview" />} />
        <Route path="/providers" element={<AdminPage page="providers" />} />
        <Route path="/routing" element={<AdminPage page="routing" />} />
        <Route path="/calls" element={<AdminPage page="calls" />} />
        <Route path="/settings" element={<AdminPage page="settings" />} />
      </Route>
      <Route path="/" element={<DebugPage />} />
      <Route path="/chat" element={<ChatPage />} />
    </Routes>
  );
}
