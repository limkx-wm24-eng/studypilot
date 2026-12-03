// Public synthetic capacity settings for isolated local Docker fixtures only.
export const syntheticPolicyEnvironment = Object.freeze({
  AUTH_WORK_PER_MINUTE: '512', AUTH_WORK_PER_CLIENT_MINUTE: '512', AUTH_WORK_PENDING: '64',
  AUTH_REGISTER_PER_IP_HOUR: '512', AUTH_REGISTER_PER_HOUR: '512',
});
export const syntheticPolicyDockerArgs = Object.entries(syntheticPolicyEnvironment).flatMap(([name,value])=>['--env',`${name}=${value}`]);
