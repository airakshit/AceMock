# How background function executions are handled. (Inngest Cloud + NextJS)

The components that run our background functions are.

## Inngest
Inngest is used for workflow orchestration, queues, retries, function traces etc. We use inngest cloud rather than using self-hosted inngest server. (if we had self-hosted inngest, we would have to manage Postgres,Redis and all infra headache.) So we simply use inngest cloud free tier.

- Inngest is not the function execution infrastructure. We will need to introduce our separate function execution environment. We have two ways to do so:
  1. Using HTTP serve(): Out next js app will serve the functions and they will be executed on Vercel's infrastructure. Inngest manages the orchestraction.
  2. Using dedicated workers: We will have to create our own VPS server which is currently not viable.

[NOTE] :- Inngest removes the logs and traces for input/output for a function after 24 hours. So reproducibility is only possible within 24 hours. If function is retried after 24 hours, we have to run it again from scratch, since we will not have the intermediate steps results.

To fix this we can simply have our own db table to store the intermediate step outputs and design a function in such a way that it first checks the db an than continues running the required steps.

## NextJS Application
NextJS runs the functions over HTTP as discussed above.
We rely on Vercel's free tier.

The execution cannot be over 5 minutes longer on vercel's free tier. But, we do not have to worry because, every inngest step is a single execution which will be less than 5 minutes. Inngest is responsible for orchestration.

We have to worry for CPU hours, which is limited on Vercel's free tier.