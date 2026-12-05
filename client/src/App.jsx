import React, { useState, useEffect, createContext, useContext } from 'react';
import { Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { api } from './api/index.js';
import { isSignedOutError } from './lib/pollState.js';
import { disposeAll as disposePlanWriters } from './lib/planWriterRegistry.js';
import LoginPage from './pages/LoginPage.jsx';
import RegisterPage from './pages/RegisterPage.jsx';
import HomePage from './pages/HomePage.jsx';
import ChangePasswordPage from './pages/ChangePasswordPage.jsx';

export const AuthContext = createContext(null);

export function useAuth() {
  return useContext(AuthContext);
}

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return (
    <div className="flex items-center justify-center min-h-screen">
      <div className="text-gray-400 text-lg">Loading...</div>
    </div>
  );
  if (!user) return <Navigate to="/login" replace />;
  return children;
}

export default function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [serverDown, setServerDown] = useState(false);
  const navigate = useNavigate();

  const checkSession = () => {
    setLoading(true);
    setServerDown(false);
    api.me()
      .then(data => setUser(data.user))
      .catch(err => {
        // Only a 401 means "not signed in". Offline or a 500 means we don't
        // know, so don't bounce a signed-in player to the login page.
        if (isSignedOutError(err)) setUser(null);
        else setServerDown(true);
      })
      .finally(() => setLoading(false));
  };

  useEffect(checkSession, []);

  const login = async (username, password) => {
    const data = await api.login(username, password);
    setUser(data.user);
    navigate('/');
  };

  const register = async (username, password, fullName) => {
    const data = await api.register(username, password, fullName);
    setUser(data.user);
    navigate('/');
  };

  const logout = async () => {
    await api.logout();
    // Only once the sign-out succeeded: if it failed the player is still signed
    // in and their edits must keep saving. (A save that races out after the
    // cookie changes is refused by the server's user check.)
    disposePlanWriters();
    setUser(null);
    navigate('/login');
  };

  if (serverDown) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-3 text-center px-4">
        <div className="text-gray-300">Can't reach the server right now.</div>
        <button onClick={checkSession} className="px-4 py-2 rounded bg-blue-600 text-white text-sm">Try again</button>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={{ user, setUser, loading, login, register, logout }}>
      {user?.mustChangePassword ? (
        <ChangePasswordPage />
      ) : (
        <Routes>
          <Route path="/login" element={user ? <Navigate to="/" /> : <LoginPage />} />
          <Route path="/register" element={user ? <Navigate to="/" /> : <RegisterPage />} />
          <Route path="/*" element={
            <ProtectedRoute>
              <HomePage />
            </ProtectedRoute>
          } />
        </Routes>
      )}
    </AuthContext.Provider>
  );
}
