- F5 no longer reloads every thread from the backend every ten minutes. The safety-net reload now
  runs at most hourly and only while the window is visible, which cuts periodic backend stalls and
  stops them while F5 is in the background.
