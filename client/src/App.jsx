import { useEffect } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './lib/auth.jsx';
import { usePrimaryCurrency, applyPrimaryCurrency } from './lib/primaryCurrency.js';
import Layout from './components/Layout.jsx';
import useScrollMemory from './lib/useScrollMemory.js';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import Ledger from './pages/Ledger.jsx';
import Search from './pages/Search.jsx';
import TransactionEdit from './pages/TransactionEdit.jsx';
import Favorites from './pages/Favorites.jsx';
import Stats from './pages/Stats.jsx';
import Settings from './pages/Settings.jsx';
import ProfileEdit from './pages/ProfileEdit.jsx';
import ProfileInfoEdit from './pages/ProfileInfoEdit.jsx';
import PasswordChange from './pages/PasswordChange.jsx';
import Withdraw from './pages/Withdraw.jsx';
import FriendManage from './pages/FriendManage.jsx';
import CategoryManage from './pages/CategoryManage.jsx';
import CategoryEdit from './pages/CategoryEdit.jsx';
import BudgetManage from './pages/BudgetManage.jsx';
import BudgetSet from './pages/BudgetSet.jsx';
import SourceEdit from './pages/SourceEdit.jsx';
import GroupMyMember from './pages/GroupMyMember.jsx';
import AdminUserCreate from './pages/AdminUserCreate.jsx';
import SourceManage from './pages/SourceManage.jsx';
import SourceDeleted from './pages/SourceDeleted.jsx';
import CardBenefits from './pages/CardBenefits.jsx';
import GroupCategoryManage from './pages/GroupCategoryManage.jsx';
import CurrencySettings from './pages/CurrencySettings.jsx';
import CurrencyAdd from './pages/CurrencyAdd.jsx';
import RecurringManage from './pages/RecurringManage.jsx';
import RecurringEdit from './pages/RecurringEdit.jsx';
import SettingsNotifications from './pages/SettingsNotifications.jsx';
import SettingsStyle from './pages/SettingsStyle.jsx';
import SettingsCustomize from './pages/SettingsCustomize.jsx';
import FriendAdd from './pages/FriendAdd.jsx';
import FriendEdit from './pages/FriendEdit.jsx';
import FavoriteAdd from './pages/FavoriteAdd.jsx';
import GroupMemberAdd from './pages/GroupMemberAdd.jsx';
import GroupMemberEdit from './pages/GroupMemberEdit.jsx';
import SettingsExport from './pages/SettingsExport.jsx';
import SettingsImport from './pages/SettingsImport.jsx';
import Notifications from './pages/Notifications.jsx';
import Cart from './pages/Cart.jsx';
import CartEdit from './pages/CartEdit.jsx';
import CartDetail from './pages/CartDetail.jsx';
import Groups from './pages/Groups.jsx';
import GroupCreate from './pages/GroupCreate.jsx';
import GroupDetail from './pages/GroupDetail.jsx';
import GroupEdit from './pages/GroupEdit.jsx';
import MemberDetail from './pages/MemberDetail.jsx';
import MemberDepositRule from './pages/MemberDepositRule.jsx';
import Admin from './pages/Admin.jsx';
import AdminUserDetail from './pages/AdminUserDetail.jsx';
import Spinner from './components/Spinner.jsx';

function Protected({ children, adminOnly }) {
  const { user, loading } = useAuth();
  if (loading) return <Spinner />;
  if (!user) return <Navigate to="/login" replace />;
  if (adminOnly && user.role !== 'admin') return <Navigate to="/" replace />;
  return children;
}

export default function App() {
  const { user, loading } = useAuth();
  const location = useLocation();
  // 목록 → 상세 → 뒤로/닫기/저장으로 돌아오면 원래 스크롤 위치로(새 화면은 맨 위에서)
  useScrollMemory();
  // 주 화폐: 로그인한 계정의 설정을 적용(합계·통계 환산). 바뀌면 전체 화면을 다시 그림
  usePrimaryCurrency();
  useEffect(() => { applyPrimaryCurrency(user?.primary_currency || 'KRW'); }, [user?.id, user?.primary_currency]);

  return (
    <Routes>
      <Route path="/login" element={user ? <Navigate to="/" replace /> : <Login />} />
      <Route path="/register" element={user ? <Navigate to="/" replace /> : <Register />} />

      <Route element={<Protected><Layout /></Protected>}>
        <Route path="/" element={<Ledger />} />
        <Route path="/search" element={<Search />} />
        {/* key=pathname: "/new"↔"/tx/:id" 전환(및 다른 거래로의 수정 화면 전환)마다 React가
            같은 컴포넌트로 보고 상태(초기값 등)를 재사용하지 않도록 매번 새로 마운트시킴 */}
        <Route path="/new" element={<TransactionEdit key={location.pathname} />} />
        <Route path="/tx/:id" element={<TransactionEdit key={location.pathname} />} />
        <Route path="/favorites" element={<Favorites />} />
        <Route path="/favorites/add" element={<FavoriteAdd />} />
        <Route path="/stats" element={<Stats />} />
        <Route path="/groups" element={<Groups />} />
        <Route path="/groups/new" element={<GroupCreate />} />
        <Route path="/groups/:id" element={<GroupDetail />} />
        <Route path="/groups/:id/edit" element={<GroupEdit />} />
        <Route path="/groups/:id/me" element={<GroupMyMember />} />
        <Route path="/groups/:id/member/:memberId" element={<MemberDetail />} />
        <Route path="/groups/:id/member/:memberId/deposit-rule" element={<MemberDepositRule />} />
        <Route path="/groups/:id/members/add" element={<GroupMemberAdd />} />
        <Route path="/groups/:id/members/:memberId/edit" element={<GroupMemberEdit />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="/settings/profile" element={<ProfileEdit />} />
        <Route path="/settings/profile/edit" element={<ProfileInfoEdit />} />
        <Route path="/settings/profile/password" element={<PasswordChange />} />
        <Route path="/settings/profile/withdraw" element={<Withdraw />} />
        <Route path="/settings/friends" element={<FriendManage />} />
        <Route path="/settings/friends/add" element={<FriendAdd />} />
        <Route path="/settings/friends/:id/edit" element={<FriendEdit />} />
        <Route path="/settings/categories" element={<CategoryManage />} />
        <Route path="/settings/categories/:type" element={<CategoryManage />} />
        <Route path="/settings/categories/:type/:id" element={<CategoryEdit key={location.pathname} />} />
        <Route path="/settings/budget" element={<BudgetManage />} />
        <Route path="/settings/budget/:type/:categoryId" element={<BudgetSet />} />
        <Route path="/settings/sources" element={<SourceManage />} />
        <Route path="/settings/sources/deleted" element={<SourceDeleted />} />
        <Route path="/settings/sources/new" element={<SourceEdit key="new" />} />
        <Route path="/settings/sources/:parentId/new" element={<SourceEdit key={location.pathname} />} />
        <Route path="/settings/sources/:id/edit" element={<SourceEdit key={location.pathname} />} />
        <Route path="/settings/card-benefits" element={<CardBenefits />} />
        <Route path="/settings/group-categories" element={<GroupCategoryManage />} />
        <Route path="/settings/currency" element={<CurrencySettings />} />
        <Route path="/settings/currency/add" element={<CurrencyAdd />} />
        <Route path="/settings/recurring" element={<RecurringManage />} />
        <Route path="/settings/recurring/:id/edit" element={<RecurringEdit />} />
        <Route path="/settings/notifications" element={<SettingsNotifications />} />
        <Route path="/settings/style" element={<SettingsStyle />} />
        <Route path="/settings/customize" element={<SettingsCustomize />} />
        <Route path="/settings/export" element={<SettingsExport />} />
        <Route path="/settings/import" element={<SettingsImport />} />
        <Route path="/notifications" element={<Notifications />} />
        {/* 장바구니 */}
        <Route path="/cart" element={<Cart />} />
        <Route path="/cart/new" element={<CartEdit />} />
        <Route path="/cart/:id" element={<CartDetail />} />
        <Route path="/cart/:id/edit" element={<CartEdit />} />
        <Route path="/admin" element={<Protected adminOnly><Admin /></Protected>} />
        <Route path="/admin/users/new" element={<Protected adminOnly><AdminUserCreate /></Protected>} />
        <Route path="/admin/users/:id" element={<Protected adminOnly><AdminUserDetail /></Protected>} />
        <Route path="/admin/defaults/categories" element={<Protected adminOnly><CategoryManage admin /></Protected>} />
        <Route path="/admin/defaults/categories/:type/:id" element={<Protected adminOnly><CategoryEdit admin key={location.pathname} /></Protected>} />
        <Route path="/admin/defaults/sources" element={<Protected adminOnly><SourceManage admin /></Protected>} />
        <Route path="/admin/defaults/sources/new" element={<Protected adminOnly><SourceEdit admin key="new" /></Protected>} />
        <Route path="/admin/defaults/sources/:parentId/new" element={<Protected adminOnly><SourceEdit admin key={location.pathname} /></Protected>} />
        <Route path="/admin/defaults/sources/:id/edit" element={<Protected adminOnly><SourceEdit admin key={location.pathname} /></Protected>} />
      </Route>

      <Route path="*" element={<Navigate to={loading ? '/login' : '/'} replace />} />
    </Routes>
  );
}
