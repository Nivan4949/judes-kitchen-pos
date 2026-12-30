import { create } from 'zustand';
import api from '../api/api';

const useAuthStore = create((set) => ({
  user: (() => {
    try {
      const stored = localStorage.getItem('user');
      return stored ? JSON.parse(stored) : null;
    } catch (e) {
      console.error('Failed to parse user from localStorage', e);
      return null;
    }
  })(),
  token: localStorage.getItem('token') || null,
  
  login: (userData, token) => {
    localStorage.setItem('user', JSON.stringify(userData));
    localStorage.setItem('token', token);
    set({ user: userData, token });
  },
  
  logout: () => {
    const token = localStorage.getItem('token');
    if (token) {
      api.post('/auth/logout', {}, {
        skipAuthRedirect: true,
        headers: { Authorization: `Bearer ${token}` }
      }).catch(() => {});
    }
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    set({ user: null, token: null });
  },
  
  isAdmin: () => {
    const { user } = useAuthStore.getState();
    return user?.role?.toUpperCase() === 'ADMIN';
  }
}));

export default useAuthStore;
