# HTTP /checkv2 is reachable only on scanadminnet (not published to the host).
bind_socket = "0.0.0.0:11333";

# TCP clients must never cause Rspamd to open arbitrary local paths or shared memory.
allow_file_and_shm_inputs = false;
