/** Shared Linux namespace-init identity and liveness evidence for Docker observations. */

/**
 * Poll a retained pidfd around each observation. A zombie can retain its
 * cgroup membership, but its process handle is readable after exit.
 * @see https://man7.org/linux/man-pages/man2/pidfd_open.2.html
 * @internal
 */
export const initSource = String.raw`
import select
def member(pid,ident):
    # Reject a PID reused before pidfd_open, including a different task in
    # the same cgroup. The managed container has its own PID namespace.
    with open('/proc/%d/status'%pid,'rb') as status:
        nested, = [line.split()[1:] for line in status if line.startswith(b'NSpid:')]
    with open('/proc/%d/cgroup'%pid,'rb') as groups:
        group = groups.read(8192)
    return nested==[str(pid).encode(),b'1'] and group in (
        ('0::/docker/'+ident+'\n').encode(),
        ('0::/system.slice/docker-'+ident+'.scope\n').encode())

def alive(handle,pid,ident):
    try:
        poll = select.poll()
        poll.register(handle,select.POLLIN)
        return member(pid,ident) and not poll.poll(0)
    except (OSError,ValueError):
        return False
`;
