using Microsoft.AspNetCore.Mvc;

namespace TodoApi.Controllers;

[Route("api/[controller]")]
[ApiController]
public class TodoItemsController : ControllerBase
{
    [HttpGet]
    public async Task<ActionResult<IEnumerable<TodoItem>>> GetTodoItems()
    {
        return await Task.FromResult(new List<TodoItem>());
    }

    [HttpGet("{id:long}")]
    public async Task<ActionResult<TodoItem>> GetTodoItem(long id)
    {
        return await Task.FromResult(new TodoItem());
    }

    [HttpPost]
    public IActionResult PostTodoItem(TodoItem item) => CreatedAtAction(nameof(GetTodoItem), new { id = item.Id }, item);

    [HttpDelete("{id}")]
    public IActionResult DeleteTodoItem(long id)
    {
        return NoContent();
    }

    [HttpGet("/status")]
    public IActionResult Status()
    {
        return Ok();
    }
}
