- F5 no longer reloads every thread from the backend every ten minutes. The safety-net reload now
  runs hourly and only while the window is visible, which removes periodic backend stalls.
